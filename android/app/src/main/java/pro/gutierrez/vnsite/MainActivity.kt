package pro.gutierrez.vnsite

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * vnsite para tablet Android (spike).
 *
 * Equivalente Android de la app GTK (.deb) y la de Windows (Tauri): una
 * ventana con el cliente web de siempre, monousuario y sin contraseña.
 * La diferencia es el backend: en Android no cabe Node como sidecar, así
 * que el servidor loopback y los puentes TCP/TLS viven en Kotlin dentro
 * de la propia app (ver LocalServer). El WebView solo habla con
 * 127.0.0.1; los enlaces externos salen al navegador del sistema.
 */
class MainActivity : Activity() {

    private var server: LocalServer? = null
    private var webView: WebView? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Una sesión remota no debe apagarse por inactividad de la tablet.
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val local = LocalServer(filesDir, assets)
        val port = local.start()
        server = local

        val view = WebView(this)
        webView = view
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // IronRDP WASM y noVNC necesitan WebAssembly y canvas; vienen
            // de serie en el WebView de Android >= 10.
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = false
            // La libreta lateral y el escritorio remoto piden ancho real,
            // sin zoom de página móvil.
            useWideViewPort = true
            loadWithOverviewMode = false
            setSupportZoom(false)
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val url = request.url
                val localUrl = url.host == "127.0.0.1" && url.port == port
                if (!localUrl && (url.scheme == "http" || url.scheme == "https")) {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url.toString())))
                    return true
                }
                return !localUrl
            }
        }
        setContentView(view)
        if (savedInstanceState == null) {
            view.loadUrl("http://127.0.0.1:$port/")
        } else {
            view.restoreState(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView?.saveState(outState)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val view = webView
        if (view != null && view.canGoBack()) view.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        webView?.destroy()
        webView = null
        server?.stop()
        server = null
        super.onDestroy()
    }
}
