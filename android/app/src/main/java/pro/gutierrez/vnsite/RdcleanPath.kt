package pro.gutierrez.vnsite

import java.io.ByteArrayOutputStream

/**
 * RDCleanPath (DER) mínimo, puerto fiel de rdp-proxy.js: el cliente
 * IronRDP WASM pide destino + X.224 Connection Request, y el puente
 * devuelve el Confirm, la cadena de certificados TLS del servidor RDP y
 * la dirección. Las credenciales nunca pasan por aquí: van cifradas
 * dentro de la sesión RDP entre el WebView y el servidor.
 */
object RdcleanPath {

    private const val VERSION = 3390 // RDCleanPath v1

    class Request(val destination: String, val x224: ByteArray)

    fun parseRequest(data: ByteArray): Request {
        val outer = readTlv(data, 0)
        require(outer.tag == 0x30) { "RDCleanPath: se esperaba SEQUENCE" }
        var version: Int? = null
        var destination: String? = null
        var x224: ByteArray? = null
        for (child in children(outer.value)) {
            val n = child.tag and 0x1F
            val inner = readTlv(child.value, 0)
            when (n) {
                0 -> version = intValue(inner.value)
                2 -> destination = inner.value.toString(Charsets.UTF_8)
                6 -> x224 = inner.value
            }
        }
        require(version == VERSION) { "RDCleanPath: versión no soportada $version" }
        require(!destination.isNullOrEmpty() && x224 != null) { "RDCleanPath: petición incompleta" }
        return Request(destination!!, x224!!)
    }

    fun buildResponse(serverAddr: String, x224Confirm: ByteArray, certChain: List<ByteArray>): ByteArray {
        val certs = wrap(0x30, concat(certChain.map { derOctets(it) }))
        return wrap(
            0x30,
            concat(
                listOf(
                    ctx(0, derInt(VERSION)),
                    ctx(6, derOctets(x224Confirm)),
                    ctx(7, certs),
                    ctx(9, derUtf8(serverAddr)),
                ),
            ),
        )
    }

    fun buildError(code: Int = 1, httpStatus: Int = 502): ByteArray {
        val err = wrap(0x30, concat(listOf(ctx(0, derInt(code)), ctx(1, derInt(httpStatus)))))
        return wrap(0x30, concat(listOf(ctx(0, derInt(VERSION)), ctx(1, err))))
    }

    /** Destino "host", "host:puerto" o "[ipv6]:puerto". Puerto por defecto 3389. */
    fun parseDestination(dest: String): Pair<String, Int> {
        val bracket = Regex("""^\[([^\]]+)\](?::(\d+))?$""").find(dest)
        val plain = Regex("""^(.+?):(\d+)$""").find(dest)
        val host: String
        val port: Int
        when {
            bracket != null -> {
                host = bracket.groupValues[1]
                port = bracket.groupValues[2].toIntOrNull() ?: 3389
            }
            plain != null -> {
                host = plain.groupValues[1]
                port = plain.groupValues[2].toInt()
            }
            else -> {
                host = dest
                port = 3389
            }
        }
        require(Regex("""^[A-Za-z0-9._:-]+$""").matches(host) && host.length <= 253) {
            "Destino RDP no válido"
        }
        require(port in 1..65535) { "Destino RDP no válido" }
        return host to port
    }

    /**
     * Negociación RDP en el X.224 Connection Confirm (MS-RDPBCGR 2.2.1.2),
     * igual que parseNegotiation en rdp-proxy.js: respuesta con
     * selectedProtocol (0 = PROTOCOL_RDP sin TLS) o fallo (5 =
     * HYBRID_REQUIRED_BY_SERVER, el servidor exige NLA).
     */
    sealed class Negotiation {
        class Response(val selectedProtocol: Int) : Negotiation()
        class Failure(val failureCode: Int) : Negotiation()
    }

    fun parseNegotiation(confirm: ByteArray): Negotiation? {
        if (confirm.size < 11 || confirm[0].toInt() != 3) return null
        val li = confirm[4].toInt() and 0xFF
        if (li < 6) return null
        val off = 4 + 1 + 6 // TPKT + LI + cabecera X.224 CC
        if (off + 8 > confirm.size) return null
        val type = confirm[off].toInt() and 0xFF
        val len = (confirm[off + 2].toInt() and 0xFF) or ((confirm[off + 3].toInt() and 0xFF) shl 8)
        val value = (0..3).fold(0) { acc, i ->
            acc or ((confirm[off + 4 + i].toInt() and 0xFF) shl (8 * i))
        }
        if (len != 8) return null
        return when (type) {
            0x02 -> Negotiation.Response(value)
            0x03 -> Negotiation.Failure(value)
            else -> null
        }
    }

    // --- ASN.1 DER mínimo ---

    private class Tlv(val tag: Int, val value: ByteArray, val next: Int)

    private fun readTlv(buf: ByteArray, off: Int): Tlv {
        val tag = buf[off].toInt() and 0xFF
        var p = off + 1
        var len = buf[p++].toInt() and 0xFF
        if (len and 0x80 != 0) {
            val n = len and 0x7F
            len = 0
            repeat(n) { len = (len shl 8) or (buf[p++].toInt() and 0xFF) }
        }
        return Tlv(tag, buf.copyOfRange(p, p + len), p + len)
    }

    private fun children(buf: ByteArray): List<Tlv> {
        val out = mutableListOf<Tlv>()
        var off = 0
        while (off < buf.size) {
            val t = readTlv(buf, off)
            out.add(t)
            off = t.next
        }
        return out
    }

    private fun intValue(buf: ByteArray): Int =
        buf.fold(0) { acc, b -> (acc shl 8) or (b.toInt() and 0xFF) }

    private fun derLen(n: Int): ByteArray {
        if (n < 0x80) return byteArrayOf(n.toByte())
        val bytes = mutableListOf<Byte>()
        var value = n
        while (value > 0) {
            bytes.add(0, (value and 0xFF).toByte())
            value = value shr 8
        }
        return byteArrayOf((0x80 or bytes.size).toByte()) + bytes.toByteArray()
    }

    private fun wrap(tag: Int, content: ByteArray): ByteArray =
        byteArrayOf(tag.toByte()) + derLen(content.size) + content

    private fun ctx(n: Int, content: ByteArray): ByteArray = wrap(0xA0 + n, content)

    private fun derInt(v: Int): ByteArray {
        if (v == 0) return wrap(0x02, byteArrayOf(0))
        val bytes = mutableListOf<Byte>()
        var value = v
        while (value > 0) {
            bytes.add(0, (value and 0xFF).toByte())
            value = value shr 8
        }
        if (bytes[0].toInt() and 0x80 != 0) bytes.add(0, 0)
        return wrap(0x02, bytes.toByteArray())
    }

    private fun derUtf8(s: String): ByteArray = wrap(0x0C, s.toByteArray(Charsets.UTF_8))
    private fun derOctets(b: ByteArray): ByteArray = wrap(0x04, b)

    private fun concat(parts: List<ByteArray>): ByteArray {
        val out = ByteArrayOutputStream()
        for (part in parts) out.write(part)
        return out.toByteArray()
    }

    private fun MutableList<Byte>.toByteArray(): ByteArray {
        val out = ByteArray(size)
        forEachIndexed { i, b -> out[i] = b }
        return out
    }
}
