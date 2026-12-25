package pro.gutierrez.vnsite

import java.io.BufferedInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import android.util.Base64

/**
 * WebSocket mínimo del lado servidor (RFC 6455), suficiente para los
 * puentes de vnsite: mensajes binarios, fragmentación entrante, ping/pong
 * y cierre. Sin dependencias: el cliente es nuestro propio WebView en
 * loopback, no internet.
 */
class WebSocket(
    private val input: BufferedInputStream,
    private val output: OutputStream,
) {
    @Volatile
    var open = true
        private set

    private val sendLock = Any()

    companion object {
        private const val GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

        fun acceptKey(key: String): String {
            val digest = MessageDigest.getInstance("SHA-1")
                .digest((key.trim() + GUID).toByteArray(Charsets.US_ASCII))
            return Base64.encodeToString(digest, Base64.NO_WRAP)
        }
    }

    /** Lee un mensaje completo (binario o texto) o null si se cerró. */
    fun readMessage(): ByteArray? {
        var assembled: MutableList<ByteArray>? = null
        while (open) {
            val frame = readFrame() ?: return null
            when (frame.opcode) {
                0x8 -> { // close
                    closeQuietly()
                    return null
                }
                0x9 -> sendFrame(0xA, frame.payload) // ping -> pong
                0xA -> Unit // pong
                0x0, 0x1, 0x2 -> {
                    if (frame.fin && assembled == null) return frame.payload
                    val parts = assembled ?: mutableListOf<ByteArray>().also { assembled = it }
                    parts.add(frame.payload)
                    if (frame.fin) {
                        val total = parts.sumOf { it.size }
                        val out = ByteArray(total)
                        var pos = 0
                        for (part in parts) {
                            part.copyInto(out, pos)
                            pos += part.size
                        }
                        return out
                    }
                }
                else -> {
                    closeQuietly()
                    return null
                }
            }
        }
        return null
    }

    fun send(data: ByteArray) {
        if (!open) return
        // Trocear a 64 KiB: noVNC e IronRDP aceptan mensajes de cualquier
        // tamaño, pero marcos enormes penalizan la latencia del puente.
        var offset = 0
        synchronized(sendLock) {
            while (offset < data.size) {
                val end = minOf(offset + 65536, data.size)
                sendFrameLocked(0x2, data.copyOfRange(offset, end))
                offset = end
            }
            if (data.isEmpty()) sendFrameLocked(0x2, data)
        }
    }

    fun close(code: Int = 1000, reason: String = "") {
        if (!open) return
        open = false
        try {
            val payload = ByteArray(2 + reason.length)
            payload[0] = (code shr 8).toByte()
            payload[1] = code.toByte()
            reason.toByteArray(Charsets.UTF_8).copyInto(payload, 2)
            synchronized(sendLock) { sendFrameLocked(0x8, payload) }
        } catch (_: Exception) {
        }
    }

    private fun closeQuietly() {
        if (!open) return
        open = false
        try {
            synchronized(sendLock) { sendFrameLocked(0x8, ByteArray(0)) }
        } catch (_: Exception) {
        }
    }

    private class Frame(val fin: Boolean, val opcode: Int, val payload: ByteArray)

    private fun readFrame(): Frame? {
        val b0 = input.read()
        if (b0 < 0) return null
        val b1 = input.read()
        if (b1 < 0) return null
        val fin = b0 and 0x80 != 0
        val opcode = b0 and 0x0F
        val masked = b1 and 0x80 != 0
        var length = (b1 and 0x7F).toLong()
        if (length == 126L) length = readUnsigned(2)
        else if (length == 127L) length = readUnsigned(8)
        if (length < 0 || length > 64L * 1024 * 1024) throw IOException("Marco WebSocket demasiado grande")
        val mask = if (masked) readExactly(4) else null
        val payload = readExactly(length.toInt())
        if (mask != null) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
            }
        }
        return Frame(fin, opcode, payload)
    }

    private fun readUnsigned(bytes: Int): Long {
        var value = 0L
        repeat(bytes) {
            val b = input.read()
            if (b < 0) throw IOException("Fin inesperado del WebSocket")
            value = (value shl 8) or b.toLong()
        }
        return value
    }

    private fun readExactly(count: Int): ByteArray {
        val buffer = ByteArray(count)
        var read = 0
        while (read < count) {
            val n = input.read(buffer, read, count - read)
            if (n < 0) throw IOException("Fin inesperado del WebSocket")
            read += n
        }
        return buffer
    }

    private fun sendFrame(opcode: Int, payload: ByteArray) {
        synchronized(sendLock) { sendFrameLocked(opcode, payload) }
    }

    private fun sendFrameLocked(opcode: Int, payload: ByteArray) {
        val header = when {
            payload.size < 126 -> byteArrayOf(
                (0x80 or opcode).toByte(), payload.size.toByte(),
            )
            payload.size <= 0xFFFF -> byteArrayOf(
                (0x80 or opcode).toByte(), 126,
                (payload.size shr 8).toByte(), payload.size.toByte(),
            )
            else -> {
                val h = ByteArray(10)
                h[0] = (0x80 or opcode).toByte()
                h[1] = 127
                var size = payload.size.toLong()
                for (i in 9 downTo 2) {
                    h[i] = (size and 0xFF).toByte()
                    size = size shr 8
                }
                h
            }
        }
        output.write(header)
        output.write(payload)
        output.flush()
    }
}
