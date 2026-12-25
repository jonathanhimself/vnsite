package pro.gutierrez.vnsite

import java.io.InputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Puentes WebSocket <-> TCP/TLS de la tablet, equivalentes a los de
 * server.js y rdp-proxy.js. El protocolo (RFB de noVNC, RDP de IronRDP
 * WASM) corre en el WebView; aquí solo se mueven bytes y, en RDP, se
 * hace el handshake TLS con el servidor destino devolviendo su cadena
 * de certificados al cliente WASM, que es quien valida con CredSSP/NLA.
 */
object Bridges {

    private const val CONNECT_TIMEOUT_MS = 15000

    /** /websockify: TCP crudo al servidor VNC, como en server.js. */
    fun vnc(ws: WebSocket, host: String, portRaw: String?) {
        val port = portRaw?.toIntOrNull() ?: 5900
        if (!Regex("""^[A-Za-z0-9._-]+$""").matches(host) || host.length > 253 ||
            port !in 1..65535
        ) {
            ws.close(1008, "Destino no valido")
            return
        }
        val tcp = try {
            Socket().apply {
                tcpNoDelay = true
                connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
            }
        } catch (e: Exception) {
            ws.close(1011, (e.message ?: "No se pudo conectar").take(100))
            return
        }
        pump(ws, tcp.getInputStream()) { data -> tcp.getOutputStream().apply { write(data); flush() } }
        try {
            tcp.close()
        } catch (_: Exception) {
        }
    }

    /** /rdp: RDCleanPath + TLS, puerto de handleRdpConnection. */
    fun rdp(ws: WebSocket) {
        var sock: Socket? = null
        try {
            val first = ws.readMessage() ?: return
            val request = RdcleanPath.parseRequest(first)
            val (host, port) = RdcleanPath.parseDestination(request.destination)
            val result = handshake(host, port, request.x224)
            sock = result.socket
            ws.send(RdcleanPath.buildResponse("$host:$port", result.confirm, result.chain))
            if (sock == null) {
                // Negociación rechazada (p. ej. NLA exigido): el Confirm
                // ya va en la respuesta para que el cliente WASM genere
                // su error y la UI pida credenciales. Dejar el WebSocket
                // abierto un momento para que lo procese y cierre él.
                Thread.sleep(10000)
                ws.close()
                return
            }
            val socket = sock
            pump(ws, socket.getInputStream()) { data ->
                socket.getOutputStream().apply { write(data); flush() }
            }
        } catch (_: Exception) {
            try {
                ws.send(RdcleanPath.buildError(1, 502))
            } catch (_: Exception) {
            }
            ws.close()
        } finally {
            try {
                sock?.close()
            } catch (_: Exception) {
            }
        }
    }

    private class Handshake(
        val confirm: ByteArray,
        val chain: List<ByteArray>,
        val socket: Socket?,
    )

    private fun handshake(host: String, port: Int, x224Request: ByteArray): Handshake {
        val tcp = Socket().apply {
            tcpNoDelay = true
            connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
            soTimeout = CONNECT_TIMEOUT_MS
        }
        try {
            tcp.getOutputStream().apply { write(x224Request); flush() }
            val input = tcp.getInputStream()
            // TPKT: version(1) reserved(1) length(2); esperar el Confirm entero.
            val header = readExactly(input, 4)
            val tpktLen = ((header[2].toInt() and 0xFF) shl 8) or (header[3].toInt() and 0xFF)
            require(tpktLen >= 4) { "TPKT no válido" }
            val confirm = header + readExactly(input, tpktLen - 4)
            val negotiation = RdcleanPath.parseNegotiation(confirm)
            if (negotiation is RdcleanPath.Negotiation.Failure) {
                tcp.close()
                return Handshake(confirm, emptyList(), null)
            }
            if (negotiation is RdcleanPath.Negotiation.Response &&
                negotiation.selectedProtocol == 0
            ) {
                // PROTOCOL_RDP: seguridad estándar, sin TLS. Puente TCP directo.
                tcp.soTimeout = 0
                return Handshake(confirm, emptyList(), tcp)
            }
            // TLS con el servidor RDP. El certificado suele ser
            // autofirmado: se acepta y la cadena se devuelve al cliente
            // WASM, igual que en rdp-proxy.js (rejectUnauthorized: false).
            var captured: Array<X509Certificate> = emptyArray()
            val trustManager = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    captured = chain
                }
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            val context = SSLContext.getInstance("TLS")
            context.init(null, arrayOf<TrustManager>(trustManager), null)
            val tls = context.socketFactory.createSocket(tcp, host, port, true) as SSLSocket
            tls.soTimeout = CONNECT_TIMEOUT_MS
            tls.startHandshake()
            tls.soTimeout = 0
            val chain = captured.map { it.encoded }
            return Handshake(confirm, chain, tls)
        } catch (e: Exception) {
            try {
                tcp.close()
            } catch (_: Exception) {
            }
            throw e
        }
    }

    /**
     * Bombea en los dos sentidos hasta que un lado cierra. El hilo que
     * lee del destino es auxiliar; el principal lee del WebSocket.
     */
    private fun pump(ws: WebSocket, fromRemote: InputStream, toRemote: (ByteArray) -> Unit) {
        val reader = Thread {
            val buffer = ByteArray(65536)
            try {
                while (true) {
                    val n = fromRemote.read(buffer)
                    if (n < 0) break
                    if (n > 0) ws.send(buffer.copyOf(n))
                }
            } catch (_: Exception) {
            } finally {
                ws.close()
            }
        }
        reader.isDaemon = true
        reader.start()
        try {
            while (true) {
                val message = ws.readMessage() ?: break
                toRemote(message)
            }
        } catch (_: Exception) {
        } finally {
            ws.close()
            try {
                fromRemote.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun readExactly(input: InputStream, count: Int): ByteArray {
        val buffer = ByteArray(count)
        var read = 0
        while (read < count) {
            val n = input.read(buffer, read, count - read)
            require(n >= 0) { "Fin inesperado del servidor RDP" }
            read += n
        }
        return buffer
    }
}
