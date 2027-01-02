plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// El cliente web se reutiliza tal cual: en tiempo de compilación se copian
// public/ y las librerías del navegador (noVNC, IronRDP WASM, xterm) a los
// assets del APK, y el servidor loopback interno los sirve con las mismas
// rutas que server.js (/novnc/, /ironrdp/, /xterm/, ...). Antes de compilar
// hay que haber hecho `npm ci` en la raíz del repo.
val webAssets = layout.buildDirectory.dir("generated/webAssets")
val syncWebAssets = tasks.register<Sync>("syncWebAssets") {
    val repo = rootProject.projectDir.parentFile
    into(webAssets)
    from(File(repo, "public")) { into("www/public") }
    from(File(repo, "node_modules/@novnc/novnc")) {
        into("www/novnc")
        include("core/**", "vendor/**", "package.json")
    }
    from(File(repo, "node_modules/ironrdp-wasm/pkg")) { into("www/ironrdp") }
    from(File(repo, "node_modules/@xterm/xterm")) { into("www/xterm") }
    from(File(repo, "node_modules/@xterm/addon-fit")) { into("www/xterm-fit") }
    doFirst {
        check(File(repo, "node_modules/ironrdp-wasm/pkg/rdp_client_bg.wasm").exists()) {
            "Falta node_modules: ejecuta `npm ci` en la raíz del repo antes de compilar."
        }
    }
}

android {
    namespace = "pro.gutierrez.vnsite"
    compileSdk = 35

    defaultConfig {
        applicationId = "pro.gutierrez.vnsite"
        // Tablet exclusivamente: minSdk 29 y supports-screens en el
        // manifiesto dejan fuera teléfonos y Android antiguos.
        minSdk = 29
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0-spike"
    }

    buildFeatures {
        buildConfig = true
    }
    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    sourceSets {
        getByName("main") {
            assets.srcDir(webAssets)
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}

tasks.named("preBuild") { dependsOn(syncWebAssets) }
