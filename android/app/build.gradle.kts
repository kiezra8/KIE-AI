plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The web address of your KIE app (your Cloudflare Pages site). Change it with -PkieUrl=... when building,
// or later inside the app (it asks for the address if the page can't be loaded).
val kieUrl = (project.findProperty("kieUrl") as String?) ?: "https://kie-ai.pages.dev/"
val buildNumber = ((project.findProperty("versionCode") as String?) ?: "1").toInt()

android {
    namespace = "ai.kie.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "ai.kie.app"
        minSdk = 26
        targetSdk = 34
        versionCode = buildNumber
        versionName = "1.$buildNumber"
        buildConfigField("String", "KIE_URL", "\"$kieUrl\"")
    }

    buildFeatures { buildConfig = true }

    // A fixed signing key, so every new build installs as an update over the previous one.
    signingConfigs {
        create("kie") {
            storeFile = file("kie-release.p12")
            storePassword = "kieandroid"
            keyAlias = "kie"
            keyPassword = "kieandroid"
            storeType = "pkcs12"
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("kie")
        }
        getByName("debug") {
            signingConfig = signingConfigs.getByName("kie")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
