plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.sreesh.ezhuthu"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.sreesh.ezhuthu"
        minSdk = 26
        targetSdk = 35
        versionCode = 5
        versionName = "2.0.0"
        // phones are arm64; the build check also makes an x86_64 copy for the emulator
        ndk { abiFilters += listOf((project.findProperty("testAbi") as String?) ?: "arm64-v8a") }
    }

    signingConfigs {
        create("release") {
            storeFile = rootProject.file("signing.jks")
            storePassword = "ezhuthu"
            keyAlias = "ezhuthu"
            keyPassword = "ezhuthu"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    // The model is read straight from the APK, so keep it uncompressed.
    androidResources { noCompress += listOf("onnx", "txt") }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    // sherpa-onnx: the same offline speech engine Uktam uses (Apache-2.0)
    implementation("com.github.k2-fsa:sherpa-onnx:1.13.3")
}
