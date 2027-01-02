# MCP de vnsite (spike)

Servidor MCP en el backend compartido (webapp y .deb): `POST /mcp`,
Streamable HTTP sin estado, JSON-RPC 2.0, token Bearer.

## Herramientas
- `list_entries` / `entry_info`: libreta sin secretos.
- `tcp_check`: ¿responde el puerto de una entrada VNC/RDP/SSH?
- `ssh_exec`: comando SSH con las credenciales guardadas (nunca salen).
- `ssh_list_files`: listar carpeta por SFTP.

Fuera del spike: captura/teclas VNC y acciones RDP. Hoy noVNC e
IronRDP viven en el navegador; haría falta un cliente RFB en el
servidor para VNC y otro camino para RDP.

## Seguridad
- Solo entradas ya guardadas en la libreta: sin destinos arbitrarios.
- Token Bearer obligatorio. Webapp: `VNSITE_MCP_TOKEN` +
  `VNSITE_MCP_USER` (usuario dueño de la libreta).
- .deb: puerto fijo 16080 en loopback, token persistente en
  `~/.local/share/vnsite/mcp-token` (600) y endpoint en
  `mcp-endpoint.json`. La app debe estar abierta.
- La aprobación de comandos que modifiquen un sistema es del agente
  (Hermes pregunta); vnsite no ejecuta nada sin token.

## Hermes
En `~/.hermes/.env`: `VNSITE_MCP_TOKEN=<contenido de mcp-token>`
En `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  vnsite:
    url: "http://127.0.0.1:16080/mcp"
    headers:
      Authorization: "Bearer ${VNSITE_MCP_TOKEN}"
    timeout: 120
```

Reinicia Hermes o `/reload mcp`. Herramientas: `mcp_vnsite_*`.
