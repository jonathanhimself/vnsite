// Spike Android (tablet) de vnsite. Sin AndroidX a propósito: Activity y
// WebView de la plataforma bastan y el APK no arrastra dependencias.
plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
