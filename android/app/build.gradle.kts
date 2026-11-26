plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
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
}

dependencies {
    // WebViewAssetLoader serves the synced web app on the appassets origin;
    // the activity is an androidx.activity.ComponentActivity whose picker
    // result comes back through registerForActivityResult. Nothing else is
    // linked into the app.
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
