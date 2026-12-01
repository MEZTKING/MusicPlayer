import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing credentials, generated on the build machine by
// scripts/make-android-keystore.js (android/keystore.properties and the key it
// points at are gitignored — no password is ever written into this file or into
// git). When the file is absent the release build is simply left unsigned; the
// debug build, which is what a fresh clone needs, is unaffected.
val releaseKeystorePropertiesFile = rootProject.file("keystore.properties")
val releaseKeystoreProperties = Properties().apply {
    if (releaseKeystorePropertiesFile.isFile) {
        releaseKeystorePropertiesFile.inputStream().use { load(it) }
    }
}

android {
    namespace = "com.roundtable.musicplayer"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.roundtable.musicplayer"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        // MainActivity guards WebView debugging with BuildConfig.DEBUG.
        buildConfig = true
    }

    signingConfigs {
        // Only defined when the generated key exists, so a clone without the
        // (gitignored) secrets still configures and builds.
        if (releaseKeystoreProperties.getProperty("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(releaseKeystoreProperties.getProperty("storeFile"))
                storePassword = releaseKeystoreProperties.getProperty("storePassword")
                keyAlias = releaseKeystoreProperties.getProperty("keyAlias")
                keyPassword = releaseKeystoreProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            // Sign with the generated key when there is one; otherwise leave the
            // release APK unsigned rather than failing the build.
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }
}

dependencies {
    // WebViewAssetLoader serves the synced web app on the appassets origin;
    // the activity is an androidx.activity.ComponentActivity whose picker
    // result comes back through registerForActivityResult. Nothing else is
    // linked into the app.
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    testImplementation("junit:junit:4.13.2")
}
