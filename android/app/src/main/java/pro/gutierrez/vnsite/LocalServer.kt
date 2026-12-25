package pro.gutierrez.vnsite

import android.content.res.AssetManager
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.concurrent.Executors

/**
 * Servidor loopback interno: el server.js de vnsite reescrito en Kotlin
 * para la tablet, sin Node. Sirve el cliente web desde los assets del APK
 * con las mismas rutas, la API monousuario sin contraseña (solo
 * 127.0.0.1, igual que las apps GTK/Windows) y los puentes WebSocket:
 * /websockify (VNC, TCP crudo) y /rdp (RDCleanPath + TLS). SSH queda
 * fuera del spike: su puente necesita una librería SSH en Android
 * (sshj/JSch) y se cierra con un motivo claro.
 */
class LocalServer(filesDir: File, private val assets: AssetManager) {

    private val book = AddressBook(File(filesDir, "libreta.json"))
    private val pool = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "vnsite-local").apply { isDaemon = true }
    }
    @Volatile
    private var running = false
    private var serverSocket: ServerSocket? = null

    fun start(): Int {
        val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        serverSocket = socket
        running = true
        pool.execute {
            while (running) {
                try {
                    val client = socket.accept()
                    pool.execute { handle(client) }
                } catch (_: Exception) {
                    if (running) Thread.sleep(50)
                }
            }
        }
        return socket.localPort
    }

    fun stop() {
        running = false
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        pool.shutdownNow()
    }

    private class Request(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private fun handle(client: Socket) {
        client.tcpNoDelay = true
        try {
            val input = BufferedInputStream(client.getInputStream())
            val output = client.getOutputStream()
            val request = readRequest(input) ?: return
            val upgrade = request.headers["upgrade"]?.lowercase() == "websocket"
            if (upgrade) {
                handleUpgrade(request, input, output)
                return
            }
            when {
                request.path.startsWith("/api/") -> handleApi(request, output)
                request.path == "/health" ->
                    respond(output, 200, "application/json", """{"ok":true,"app":"vnsite"}""")
                request.path == "/tablet.css" ->
                    respond(output, 200, "text/css; charset=utf-8", TABLET_CSS)
                else -> serveStatic(request.path, output)
            }
        } catch (_: Exception) {
            // Conexión cortada por el WebView o el destino: nada que hacer.
        } finally {
            try {
                client.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun readRequest(input: BufferedInputStream): Request? {
        val head = StringBuilder()
        var matched = 0
        while (true) {
            val b = input.read()
            if (b < 0) return null
            head.append(b.toChar())
            matched = when {
                matched == 0 && b == '\r'.code -> 1
                matched == 1 && b == '\n'.code -> 2
                matched == 2 && b == '\r'.code -> 3
                matched == 3 && b == '\n'.code -> 4
                else -> if (b == '\r'.code) 1 else 0
            }
            if (matched == 4) break
            if (head.length > 65536) return null
        }
        val lines = head.toString().split("\r\n")
        val first = lines.firstOrNull()?.split(" ") ?: return null
        if (first.size < 2) return null
        val headers = mutableMapOf<String, String>()
        for (line in lines.drop(1)) {
            val i = line.indexOf(':')
            if (i > 0) headers[line.substring(0, i).trim().lowercase()] =
                line.substring(i + 1).trim()
        }
        val target = first[1]
        val path = target.substringBefore('?')
        val query = target.substringAfter('?', "")
            .split('&')
            .filter { it.contains('=') }
            .associate {
                URLDecoder.decode(it.substringBefore('='), "UTF-8") to
                    URLDecoder.decode(it.substringAfter('='), "UTF-8")
            }
        val length = headers["content-length"]?.toIntOrNull() ?: 0
        val body = if (length > 0) {
            val buffer = ByteArray(minOf(length, 8 * 1024 * 1024))
            var read = 0
            while (read < buffer.size) {
                val n = input.read(buffer, read, buffer.size - read)
                if (n < 0) break
                read += n
            }
            buffer.copyOf(read)
        } else ByteArray(0)
        return Request(first[0], URLDecoder.decode(path, "UTF-8"), query, headers, body)
    }

    // --- API monousuario (misma forma que server.js en modo single-user) ---

    private fun handleApi(request: Request, output: OutputStream) {
        val route = "${request.method} ${request.path}"
        if (request.method != "GET" && request.headers["x-requested-with"] != "vnsite") {
            return json(output, 403, JSONObject().put("error", "Falta cabecera de petición"))
        }
        val body = try {
            if (request.body.isEmpty()) JSONObject()
            else JSONObject(request.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            return json(output, 400, JSONObject().put("error", "JSON no válido"))
        }
        try {
            when {
                route == "GET /api/me" -> json(
                    output, 200,
                    JSONObject()
                        .put(
                            "user",
                            JSONObject().put("id", 1).put("username", "local").put("role", "admin"),
                        )
                        .put("prefs", book.prefs())
                        .put("singleUser", true),
                )
                route == "PUT /api/me/prefs" ->
                    json(output, 200, JSONObject().put("prefs", book.setPrefs(body)))
                route == "POST /api/logout" ->
                    json(output, 200, JSONObject().put("ok", true))
                route == "GET /api/entries" ->
                    json(output, 200, JSONObject().put("entries", book.listEntries()))
                route == "POST /api/entries" -> {
                    val id = book.createEntry(body)
                    if (id == null) {
                        json(output, 400, JSONObject().put("error", "Datos de la entrada no válidos"))
                    } else {
                        json(output, 201, JSONObject().put("id", id))
                    }
                }
                route == "GET /api/groups" ->
                    json(output, 200, JSONObject().put("groups", book.listGroups()))
                route == "POST /api/groups" -> {
                    val id = book.createGroup(body)
                    if (id == null) {
                        json(output, 400, JSONObject().put("error", "El grupo necesita un nombre"))
                    } else {
                        json(output, 201, JSONObject().put("id", id))
                    }
                }
                route == "GET /api/address-book/export" ||
                    route == "POST /api/address-book/export" -> {
                    val includeSecrets = body.optBoolean("includeSecrets")
                    val passphrase = body.optString("passphrase")
                    if (passphrase.isNotEmpty() && passphrase.length < 8) {
                        json(
                            output, 400,
                            JSONObject().put(
                                "error",
                                "La frase de paso debe tener al menos 8 caracteres",
                            ),
                        )
                    } else if (includeSecrets && passphrase.isNotEmpty()) {
                        // Sin WebCrypto el cliente pide el cifrado al
                        // servidor; en la tablet el origen loopback es
                        // contexto seguro y el cliente cifra él mismo.
                        // Este respaldo queda fuera del spike.
                        json(
                            output, 501,
                            JSONObject().put(
                                "error",
                                "Exportación cifrada en servidor no disponible en Android",
                            ),
                        )
                    } else {
                        json(output, 200, book.export(includeSecrets))
                    }
                }
                route == "POST /api/address-book/import" -> {
                    val data = body.optJSONObject("data") ?: body
                    if (data.optInt("version") == 2 && data.has("ciphertext")) {
                        json(
                            output, 400,
                            JSONObject().put(
                                "error",
                                "Este archivo está cifrado: introduce la frase de paso para importarlo",
                            ),
                        )
                    } else {
                        json(output, 200, book.import(data))
                    }
                }
                else -> {
                    val entryMatch = Regex("""^/api/entries/(\d+)(/connect)?$""")
                        .find(request.path)
                    val groupMatch = Regex("""^/api/groups/(\d+)$""").find(request.path)
                    when {
                        entryMatch != null && request.method == "POST" &&
                            entryMatch.groupValues[2] == "/connect" -> {
                            val entry = book.connectEntry(entryMatch.groupValues[1].toInt())
                            if (entry == null) {
                                json(
                                    output, 404,
                                    JSONObject().put("error", "Entrada no encontrada"),
                                )
                            } else {
                                json(output, 200, JSONObject().put("entry", entry))
                            }
                        }
                        entryMatch != null && request.method == "PUT" -> {
                            when (book.updateEntry(entryMatch.groupValues[1].toInt(), body)) {
                                null -> json(
                                    output, 404,
                                    JSONObject().put("error", "Entrada no encontrada"),
                                )
                                false -> json(
                                    output, 400,
                                    JSONObject().put("error", "Datos de la entrada no válidos"),
                                )
                                true -> json(output, 200, JSONObject().put("ok", true))
                            }
                        }
                        entryMatch != null && request.method == "DELETE" -> {
                            if (book.deleteEntry(entryMatch.groupValues[1].toInt())) {
                                json(output, 200, JSONObject().put("ok", true))
                            } else {
                                json(
                                    output, 404,
                                    JSONObject().put("error", "Entrada no encontrada"),
                                )
                            }
                        }
                        groupMatch != null && request.method == "PUT" -> {
                            when (book.updateGroup(groupMatch.groupValues[1].toInt(), body)) {
                                null -> json(
                                    output, 404,
                                    JSONObject().put("error", "Grupo no encontrado"),
                                )
                                false -> json(
                                    output, 400,
                                    JSONObject().put("error", "Grupo no válido"),
                                )
                                true -> json(output, 200, JSONObject().put("ok", true))
                            }
                        }
                        groupMatch != null && request.method == "DELETE" -> {
                            if (book.deleteGroup(groupMatch.groupValues[1].toInt())) {
                                json(output, 200, JSONObject().put("ok", true))
                            } else {
                                json(
                                    output, 404,
                                    JSONObject().put("error", "Grupo no encontrado"),
                                )
                            }
                        }
                        else -> json(
                            output, 404,
                            JSONObject().put("error", "Ruta no encontrada"),
                        )
                    }
                }
            }
        } catch (e: IllegalArgumentException) {
            json(output, 400, JSONObject().put("error", e.message ?: "Datos no válidos"))
        } catch (_: Exception) {
            json(output, 500, JSONObject().put("error", "Error interno"))
        }
    }

    // --- Estáticos desde assets, mismas rutas que server.js ---

    private fun serveStatic(path: String, output: OutputStream) {
        val assetPath = when {
            path == "/" || path == "/index.html" -> "www/public/index.html"
            path.startsWith("/novnc/") -> "www/novnc/" + path.removePrefix("/novnc/")
            path.startsWith("/ironrdp/") -> "www/ironrdp/" + path.removePrefix("/ironrdp/")
            path.startsWith("/xterm-fit/") -> "www/xterm-fit/" + path.removePrefix("/xterm-fit/")
            path.startsWith("/xterm/") -> "www/xterm/" + path.removePrefix("/xterm/")
            else -> "www/public" + path
        }
        if (assetPath.contains("..")) {
            return respond(output, 403, "text/plain", "Forbidden")
        }
        val bytes = try {
            assets.open(assetPath).use { it.readBytes() }
        } catch (_: Exception) {
            return respond(output, 404, "text/plain", "Not found")
        }
        val finalBytes = if (assetPath == "www/public/index.html") {
            // Layout tablet sin tocar el cliente compartido: se inyecta
            // una hoja extra al servir el índice.
            bytes.toString(Charsets.UTF_8)
                .replace("</head>", "<link rel=\"stylesheet\" href=\"/tablet.css\"></head>")
                .toByteArray(Charsets.UTF_8)
        } else bytes
        respondBytes(output, 200, mime(assetPath), finalBytes)
    }

    private fun mime(path: String): String = when {
        path.endsWith(".html") -> "text/html; charset=utf-8"
        path.endsWith(".js") || path.endsWith(".mjs") -> "text/javascript; charset=utf-8"
        path.endsWith(".css") -> "text/css; charset=utf-8"
        path.endsWith(".json") -> "application/json"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".svg") -> "image/svg+xml"
        path.endsWith(".ico") -> "image/x-icon"
        path.endsWith(".wasm") -> "application/wasm"
        path.endsWith(".webmanifest") -> "application/manifest+json"
        else -> "application/octet-stream"
    }

    // --- Puentes WebSocket ---

    private fun handleUpgrade(request: Request, input: BufferedInputStream, output: OutputStream) {
        val key = request.headers["sec-websocket-key"] ?: return
        val head = "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: ${WebSocket.acceptKey(key)}\r\n\r\n"
        output.write(head.toByteArray(Charsets.US_ASCII))
        output.flush()
        val ws = WebSocket(input, output)
        when (request.path) {
            "/websockify" -> Bridges.vnc(ws, request.query["host"] ?: "", request.query["port"])
            "/rdp" -> Bridges.rdp(ws)
            "/ssh" -> ws.close(1011, "SSH aun no disponible en Android (spike)")
            else -> ws.close(1008, "Ruta no valida")
        }
    }

    private fun json(output: OutputStream, code: Int, body: JSONObject) {
        respond(output, code, "application/json; charset=utf-8", body.toString())
    }

    private fun respond(output: OutputStream, code: Int, type: String, body: String) {
        respondBytes(output, code, type, body.toByteArray(Charsets.UTF_8))
    }

    private fun respondBytes(output: OutputStream, code: Int, type: String, body: ByteArray) {
        val reason = when (code) {
            200 -> "OK"; 201 -> "Created"; 400 -> "Bad Request"
            403 -> "Forbidden"; 404 -> "Not Found"; 500 -> "Internal Server Error"
            501 -> "Not Implemented"; else -> "OK"
        }
        val head = "HTTP/1.1 $code $reason\r\n" +
            "Content-Type: $type\r\n" +
            "Content-Length: ${body.size}\r\n" +
            "Cache-Control: no-cache\r\n" +
            "X-Content-Type-Options: nosniff\r\n" +
            "Referrer-Policy: no-referrer\r\n" +
            "Connection: close\r\n\r\n"
        output.write(head.toByteArray(Charsets.US_ASCII))
        output.write(body)
        output.flush()
    }

    companion object {
        // Layout para pantalla grande: libreta lateral ancha y fija,
        // objetivos táctiles de 44px y barra que no se rompe en vertical.
        private const val TABLET_CSS = """
            @media (min-width: 600px) {
              #address-book { width: 320px; }
              #address-book.collapsed { display: none; }
              button, .ab-connect, select, input { min-height: 44px; }
              .ab-card { padding: 12px; }
              #toolbar { flex-wrap: wrap; row-gap: 6px; }
              dialog { width: min(92vw, 520px); }
            }
            @media (min-width: 600px) and (orientation: portrait) {
              #address-book { width: 280px; }
            }
        """
    }
}
