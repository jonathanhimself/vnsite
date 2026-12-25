package pro.gutierrez.vnsite

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Libreta local monousuario de la tablet, equivalente al SQLite de las
 * apps GTK/Windows pero en un JSON en el almacenamiento privado de la
 * app. Las contraseñas y claves SSH guardadas van cifradas con AES-GCM
 * y una clave del Android KeyStore que nunca sale del dispositivo; en
 * claro solo se entregan al propio cliente al conectar o al exportar
 * con frase de paso, igual que en server.js.
 */
class AddressBook(private val file: File) {

    private var data: JSONObject = load()

    @Synchronized
    private fun load(): JSONObject {
        if (file.exists()) {
            try {
                return JSONObject(file.readText())
            } catch (_: Exception) {
                // Libreta ilegible: empezar vacía antes que no arrancar.
            }
        }
        return JSONObject().apply {
            put("nextEntryId", 1)
            put("nextGroupId", 1)
            put("entries", JSONArray())
            put("groups", JSONArray())
            put("prefs", JSONObject().apply {
                put("shareClipboard", true)
                put("whatsNewSeen", "")
            })
        }
    }

    @Synchronized
    private fun save() {
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(data.toString())
        tmp.renameTo(file)
    }

    private fun entries(): JSONArray = data.getJSONArray("entries")
    private fun groups(): JSONArray = data.getJSONArray("groups")

    // --- Preferencias ---

    @Synchronized
    fun prefs(): JSONObject = JSONObject(data.getJSONObject("prefs").toString())

    @Synchronized
    fun setPrefs(patch: JSONObject): JSONObject {
        val prefs = data.getJSONObject("prefs")
        if (patch.has("shareClipboard")) {
            prefs.put("shareClipboard", patch.optBoolean("shareClipboard", true))
        }
        if (patch.has("whatsNewSeen")) {
            prefs.put("whatsNewSeen", patch.optString("whatsNewSeen").take(64))
        }
        save()
        return prefs()
    }

    // --- Entradas ---

    @Synchronized
    fun listEntries(): JSONArray {
        val out = JSONArray()
        for (i in 0 until entries().length()) out.put(publicEntry(entries().getJSONObject(i)))
        return out
    }

    @Synchronized
    fun createEntry(body: JSONObject): Int? {
        val clean = validEntry(body) ?: return null
        val groupId = groupIdFrom(body, null)
        if (groupId == INVALID) return null
        val id = data.getInt("nextEntryId")
        data.put("nextEntryId", id + 1)
        val entry = JSONObject(clean.toString()).apply {
            put("id", id)
            put("groupId", groupId ?: JSONObject.NULL)
            put("passwordEnc", encryptOrNull(body.optString("password")))
            put("sshKeyEnc", keyEncFrom(body, null) ?: JSONObject.NULL)
            put("lastUsedAt", JSONObject.NULL)
        }
        entries().put(entry)
        save()
        return id
    }

    @Synchronized
    fun updateEntry(id: Int, body: JSONObject): Boolean? {
        val existing = entryById(id) ?: return null
        val clean = validEntry(body) ?: return false
        val groupId = groupIdFrom(body, existing)
        if (groupId == INVALID) return false
        for (key in clean.keys()) existing.put(key, clean.get(key))
        existing.put("groupId", groupId ?: JSONObject.NULL)
        when {
            body.optString("password").isNotEmpty() ->
                existing.put("passwordEnc", encryptOrNull(body.optString("password")))
            body.optBoolean("clearPassword") -> existing.put("passwordEnc", JSONObject.NULL)
        }
        existing.put("sshKeyEnc", keyEncFrom(body, existing) ?: JSONObject.NULL)
        save()
        return true
    }

    @Synchronized
    fun deleteEntry(id: Int): Boolean {
        val list = entries()
        for (i in 0 until list.length()) {
            if (list.getJSONObject(i).getInt("id") == id) {
                list.remove(i)
                save()
                return true
            }
        }
        return false
    }

    /** Datos para conectar; la contraseña solo si no es SSH, como en server.js. */
    @Synchronized
    fun connectEntry(id: Int): JSONObject? {
        val entry = entryById(id) ?: return null
        entry.put("lastUsedAt", System.currentTimeMillis())
        save()
        val isSsh = entry.optString("protocol") == "ssh"
        return JSONObject().apply {
            put("id", id)
            put("name", entry.optString("name"))
            put("protocol", entry.optString("protocol"))
            put("host", entry.optString("host"))
            put("port", entry.optInt("port"))
            put("username", entry.optString("username"))
            put("hasPassword", !entry.isNull("passwordEnc"))
            put("hasKey", !entry.isNull("sshKeyEnc"))
            put("groupId", entry.opt("groupId") ?: JSONObject.NULL)
            put("password", if (isSsh) "" else decryptOrEmpty(entry.optString("passwordEnc")))
        }
    }

    // --- Grupos ---

    @Synchronized
    fun listGroups(): JSONArray {
        val out = JSONArray()
        for (i in 0 until groups().length()) {
            val g = groups().getJSONObject(i)
            out.put(JSONObject().apply {
                put("id", g.getInt("id"))
                put("name", g.optString("name"))
                put("parentId", g.opt("parentId") ?: JSONObject.NULL)
                put("sortOrder", g.optInt("sortOrder"))
            })
        }
        return out
    }

    @Synchronized
    fun createGroup(body: JSONObject): Int? {
        val name = body.optString("name").trim().take(120)
        if (name.isEmpty()) return null
        val parentId = parentIdFrom(body)
        if (parentId == INVALID) return null
        val id = data.getInt("nextGroupId")
        data.put("nextGroupId", id + 1)
        groups().put(JSONObject().apply {
            put("id", id)
            put("name", name)
            put("parentId", parentId ?: JSONObject.NULL)
            put("sortOrder", 0)
        })
        save()
        return id
    }

    @Synchronized
    fun updateGroup(id: Int, body: JSONObject): Boolean? {
        val existing = groupById(id) ?: return null
        val name = if (body.has("name")) body.optString("name").trim().take(120)
        else existing.optString("name")
        if (name.isEmpty()) return false
        val parentId = if (body.has("parentId")) parentIdFrom(body)
        else existing.opt("parentId") as? Int
        if (parentId == INVALID) return false
        if (groupCycle(id, parentId)) return false
        existing.put("name", name)
        existing.put("parentId", parentId ?: JSONObject.NULL)
        save()
        return true
    }

    /** Borrar un grupo nunca pierde nada: subgrupos y PC suben al padre. */
    @Synchronized
    fun deleteGroup(id: Int): Boolean {
        val existing = groupById(id) ?: return false
        val parent = existing.opt("parentId")
        for (i in 0 until groups().length()) {
            val g = groups().getJSONObject(i)
            if (g.opt("parentId") == id) g.put("parentId", parent ?: JSONObject.NULL)
        }
        for (i in 0 until entries().length()) {
            val e = entries().getJSONObject(i)
            if (e.opt("groupId") == id) e.put("groupId", parent ?: JSONObject.NULL)
        }
        val list = groups()
        for (i in 0 until list.length()) {
            if (list.getJSONObject(i).getInt("id") == id) {
                list.remove(i)
                break
            }
        }
        save()
        return true
    }

    // --- Exportar / importar (formato vnsite-address-book v1) ---

    @Synchronized
    fun export(includeSecrets: Boolean): JSONObject {
        fun exportEntry(e: JSONObject): JSONObject = JSONObject().apply {
            put("name", e.optString("name"))
            put("protocol", e.optString("protocol"))
            put("host", e.optString("host"))
            put("port", e.optInt("port"))
            put("username", e.optString("username"))
            put("favorite", e.optBoolean("favorite"))
            put("hasPassword", !e.isNull("passwordEnc"))
            put("hasSshKey", !e.isNull("sshKeyEnc"))
            if (includeSecrets) {
                val password = decryptOrEmpty(e.optString("passwordEnc"))
                if (password.isNotEmpty()) put("password", password)
                val keyJson = decryptOrEmpty(e.optString("sshKeyEnc"))
                if (keyJson.isNotEmpty()) {
                    try {
                        val parsed = JSONObject(keyJson)
                        if (parsed.optString("key").isNotEmpty()) {
                            put("sshKey", parsed.optString("key"))
                            if (parsed.optString("passphrase").isNotEmpty()) {
                                put("sshPassphrase", parsed.optString("passphrase"))
                            }
                        }
                    } catch (_: Exception) {
                    }
                }
            }
        }
        fun node(group: JSONObject, seen: MutableSet<Int>): JSONObject {
            val id = group.getInt("id")
            val children = JSONArray()
            val own = JSONArray()
            if (seen.add(id)) {
                for (i in 0 until groups().length()) {
                    val g = groups().getJSONObject(i)
                    if (g.opt("parentId") == id) children.put(node(g, seen))
                }
                for (i in 0 until entries().length()) {
                    val e = entries().getJSONObject(i)
                    if (e.opt("groupId") == id) own.put(exportEntry(e))
                }
            }
            return JSONObject().apply {
                put("name", group.optString("name"))
                put("groups", children)
                put("entries", own)
            }
        }
        val rootGroups = JSONArray()
        for (i in 0 until groups().length()) {
            val g = groups().getJSONObject(i)
            if (g.isNull("parentId")) rootGroups.put(node(g, mutableSetOf()))
        }
        val rootEntries = JSONArray()
        for (i in 0 until entries().length()) {
            val e = entries().getJSONObject(i)
            if (e.isNull("groupId")) rootEntries.put(exportEntry(e))
        }
        return JSONObject().apply {
            put("format", "vnsite-address-book")
            put("version", 1)
            if (includeSecrets) put("secretsIncluded", true)
            put("exportedAt", java.time.Instant.now().toString())
            put("groups", rootGroups)
            put("entries", rootEntries)
        }
    }

    /** Importación con fusión: reutiliza grupos por ruta y salta duplicados. */
    @Synchronized
    fun import(book: JSONObject): JSONObject {
        require(book.optString("format") == "vnsite-address-book") {
            "Formato de libreta no reconocido"
        }
        var groupsCreated = 0
        var entriesCreated = 0
        var entriesSkipped = 0

        fun findGroup(name: String, parentId: Int?): Int? {
            for (i in 0 until groups().length()) {
                val g = groups().getJSONObject(i)
                val parent = g.opt("parentId") as? Int
                if (parent == parentId && g.optString("name").equals(name, ignoreCase = true)) {
                    return g.getInt("id")
                }
            }
            return null
        }
        fun importEntry(raw: JSONObject, groupId: Int?) {
            val clean = validEntry(raw)
            if (clean == null) {
                entriesSkipped++
                return
            }
            for (i in 0 until entries().length()) {
                val e = entries().getJSONObject(i)
                if (e.optString("name").equals(clean.optString("name"), ignoreCase = true) &&
                    e.optString("host").equals(clean.optString("host"), ignoreCase = true) &&
                    e.optInt("port") == clean.optInt("port") &&
                    e.optString("protocol") == clean.optString("protocol")
                ) {
                    entriesSkipped++
                    return
                }
            }
            val id = data.getInt("nextEntryId")
            data.put("nextEntryId", id + 1)
            entries().put(JSONObject(clean.toString()).apply {
                put("id", id)
                put("groupId", groupId ?: JSONObject.NULL)
                // Secretos solo del sobre cifrado ya descifrado por el
                // cliente; en un archivo en claro el cliente no los manda
                // y aquí quedan a null igualmente si vinieran sin cifrar
                // marcados como tales no hay forma de distinguirlos: se
                // aceptan solo si el archivo declara secretsIncluded.
                val withSecrets = book.optBoolean("secretsIncluded")
                put(
                    "passwordEnc",
                    if (withSecrets) encryptOrNull(raw.optString("password")) else JSONObject.NULL,
                )
                put(
                    "sshKeyEnc",
                    if (withSecrets && raw.optString("sshKey").isNotEmpty()) {
                        encryptOrNull(
                            JSONObject().apply {
                                put("key", raw.optString("sshKey"))
                                put("passphrase", raw.optString("sshPassphrase"))
                            }.toString(),
                        )
                    } else JSONObject.NULL,
                )
                put("lastUsedAt", JSONObject.NULL)
            })
            entriesCreated++
        }
        fun importGroup(raw: JSONObject, parentId: Int?) {
            val name = raw.optString("name").trim().take(120)
            if (name.isEmpty()) return
            var id = findGroup(name, parentId)
            if (id == null) {
                id = data.getInt("nextGroupId")
                data.put("nextGroupId", id + 1)
                groups().put(JSONObject().apply {
                    put("id", id)
                    put("name", name)
                    put("parentId", parentId ?: JSONObject.NULL)
                    put("sortOrder", 0)
                })
                groupsCreated++
            }
            val sub = raw.optJSONArray("groups") ?: JSONArray()
            for (i in 0 until sub.length()) importGroup(sub.getJSONObject(i), id)
            val own = raw.optJSONArray("entries") ?: JSONArray()
            for (i in 0 until own.length()) importEntry(own.getJSONObject(i), id)
        }
        val rootGroups = book.optJSONArray("groups") ?: JSONArray()
        for (i in 0 until rootGroups.length()) importGroup(rootGroups.getJSONObject(i), null)
        val rootEntries = book.optJSONArray("entries") ?: JSONArray()
        for (i in 0 until rootEntries.length()) importEntry(rootEntries.getJSONObject(i), null)
        save()
        return JSONObject().apply {
            put("ok", true)
            put("groupsCreated", groupsCreated)
            put("entriesCreated", entriesCreated)
            put("entriesSkipped", entriesSkipped)
        }
    }

    // --- Internos ---

    private fun publicEntry(e: JSONObject): JSONObject = JSONObject().apply {
        put("id", e.getInt("id"))
        put("name", e.optString("name"))
        put("protocol", e.optString("protocol"))
        put("host", e.optString("host"))
        put("port", e.optInt("port"))
        put("username", e.optString("username"))
        put("favorite", e.optBoolean("favorite"))
        put("hasPassword", !e.isNull("passwordEnc"))
        put("hasKey", !e.isNull("sshKeyEnc"))
        put("groupId", e.opt("groupId") ?: JSONObject.NULL)
        put("lastUsedAt", e.opt("lastUsedAt") ?: JSONObject.NULL)
    }

    private fun entryById(id: Int): JSONObject? {
        for (i in 0 until entries().length()) {
            val e = entries().getJSONObject(i)
            if (e.getInt("id") == id) return e
        }
        return null
    }

    private fun groupById(id: Int): JSONObject? {
        for (i in 0 until groups().length()) {
            val g = groups().getJSONObject(i)
            if (g.getInt("id") == id) return g
        }
        return null
    }

    private fun validEntry(body: JSONObject): JSONObject? {
        val name = body.optString("name").trim().take(120)
        val protocol = body.optString("protocol")
        val host = body.optString("host").trim().take(253)
        val port = body.optInt("port", -1)
        if (name.isEmpty() || protocol !in setOf("vnc", "rdp", "ssh")) return null
        if (!Regex("""^[A-Za-z0-9._-]+$""").matches(host)) return null
        if (port !in 1..65535) return null
        return JSONObject().apply {
            put("name", name)
            put("protocol", protocol)
            put("host", host)
            put("port", port)
            put("username", body.optString("username").trim().take(120))
            put("favorite", body.optBoolean("favorite"))
        }
    }

    private fun groupIdFrom(body: JSONObject, existing: JSONObject?): Int? {
        if (!body.has("groupId")) return existing?.opt("groupId") as? Int
        if (body.isNull("groupId")) return null
        val id = body.optInt("groupId", 0)
        if (id == 0) return null
        return if (groupById(id) != null) id else INVALID
    }

    private fun parentIdFrom(body: JSONObject): Int? {
        if (!body.has("parentId") || body.isNull("parentId")) return null
        val id = body.optInt("parentId", 0)
        if (id == 0) return null
        return if (groupById(id) != null) id else INVALID
    }

    private fun groupCycle(id: Int, parentId: Int?): Boolean {
        var cur = parentId
        while (cur != null) {
            if (cur == id) return true
            cur = groupById(cur)?.opt("parentId") as? Int
        }
        return false
    }

    private fun keyEncFrom(body: JSONObject, existing: JSONObject?): String? {
        if (body.optString("sshKey").isNotEmpty()) {
            return encryptOrNull(
                JSONObject().apply {
                    put("key", body.optString("sshKey"))
                    put("passphrase", body.optString("sshPassphrase"))
                }.toString(),
            )
        }
        if (body.optBoolean("clearKey")) return null
        return existing?.optString("sshKeyEnc")?.takeIf { it.isNotEmpty() }
    }

    // --- Cifrado en reposo con Android KeyStore ---

    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encryptOrNull(plain: String): String? {
        if (plain.isEmpty()) return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(encrypted, Base64.NO_WRAP)
    }

    private fun decryptOrEmpty(stored: String): String {
        if (stored.isEmpty() || !stored.contains(":")) return ""
        return try {
            val (ivB64, dataB64) = stored.split(":", limit = 2)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                secretKey(),
                GCMParameterSpec(128, Base64.decode(ivB64, Base64.NO_WRAP)),
            )
            cipher.doFinal(Base64.decode(dataB64, Base64.NO_WRAP)).toString(Charsets.UTF_8)
        } catch (_: Exception) {
            ""
        }
    }

    companion object {
        private const val KEY_ALIAS = "vnsite-libreta"
        private val INVALID = -1
    }
}
