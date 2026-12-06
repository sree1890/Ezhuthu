package com.sreesh.ezhuthu

import android.content.res.AssetManager
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineNemoEncDecCtcModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

/**
 * Offline Malayalam speech recognition on the phone:
 * AI4Bharat IndicConformer (Malayalam, int8) run by sherpa-onnx, set up the same way as Uktam.
 * Exposed to the page as window.OfflineAsr; answers go back through window.ezOffline.
 */
class OfflineAsr(private val assets: AssetManager, private val web: WebView) {
    private val worker = Executors.newSingleThreadExecutor()
    @Volatile private var recognizer: OfflineRecognizer? = null
    @Volatile private var loading = false

    private fun js(code: String) = web.post { web.evaluateJavascript(code, null) }

    @JavascriptInterface
    fun load() {
        if (recognizer != null) { js("window.ezOffline && ezOffline.onReady(true,'')"); return }
        if (loading) return
        loading = true
        worker.execute {
            try {
                val config = OfflineRecognizerConfig(
                    modelConfig = OfflineModelConfig(
                        nemo = OfflineNemoEncDecCtcModelConfig(model = "ml/model.int8.onnx"),
                        tokens = "ml/tokens.txt",
                        numThreads = Runtime.getRuntime().availableProcessors().coerceAtMost(4),
                        debug = false,
                    ),
                    featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
                )
                recognizer = OfflineRecognizer(assets, config)
                js("window.ezOffline && ezOffline.onReady(true,'')")
            } catch (t: Throwable) {
                js("window.ezOffline && ezOffline.onReady(false, ${JSONObject.quote(t.toString())})")
            } finally {
                loading = false
            }
        }
    }

    /** pcm16 = base64 of 16 kHz mono little-endian 16-bit samples. */
    @JavascriptInterface
    fun transcribe(id: Int, pcm16: String) {
        worker.execute {
            try {
                val rec = recognizer ?: throw IllegalStateException("engine not loaded")
                val bytes = Base64.decode(pcm16, Base64.DEFAULT)
                val shorts = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                val pad = 4000 // 0.25 s of silence on each side helps the first and last word
                val samples = FloatArray(shorts.remaining() + pad * 2)
                var i = pad
                while (shorts.hasRemaining()) samples[i++] = shorts.get() / 32768f
                val stream = rec.createStream()
                val text = try {
                    stream.acceptWaveform(samples, sampleRate = 16000)
                    rec.decode(stream)
                    rec.getResult(stream).text
                } finally {
                    stream.release()
                }
                js("window.ezOffline && ezOffline.onResult($id, ${JSONObject.quote(text.trim())}, null)")
            } catch (t: Throwable) {
                js("window.ezOffline && ezOffline.onResult($id, '', ${JSONObject.quote(t.toString())})")
            }
        }
    }

    fun release() {
        worker.execute { recognizer?.release(); recognizer = null }
        worker.shutdown()
    }
}
