package pro.gutierrez.vnsite

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Vectores generados con el rdp-proxy.js actual de vnsite: el puerto a
 * Kotlin debe producir exactamente los mismos bytes DER.
 */
class RdcleanPathTest {

    private fun hex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it) }

    private fun unhex(text: String): ByteArray =
        text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test
    fun buildResponseCoincideConNode() {
        val confirm = byteArrayOf(3, 0, 0, 11, 6, 0xD0.toByte(), 0, 0, 0, 0, 0)
        val response = RdcleanPath.buildResponse(
            "pc:3389",
            confirm,
            listOf(byteArrayOf(1, 2, 3)),
        )
        assertEquals(
            "3029a00402020d3ea60d040b0300000b06d00000000000" +
                "a70730050403010203a9090c0770633a33333839",
            hex(response),
        )
    }

    @Test
    fun parseRequestLeeDestinoYX224() {
        // SEQUENCE { [0] int 3390, [2] utf8 "pc.local", [6] octets 3a2b3c4d5e }
        val request = RdcleanPath.parseRequest(
            unhex("301ba00402020d3ea20a0c0870632e6c6f63616ca60704053a2b3c4d5e"),
        )
        assertEquals("pc.local", request.destination)
        assertArrayEquals(unhex("3a2b3c4d5e"), request.x224)
    }

    @Test
    fun parseNegotiationDistingueRespuestaYFallo() {
        val response = RdcleanPath.parseNegotiation(
            byteArrayOf(3, 0, 0, 19, 14, 0xD0.toByte(), 0, 0, 0, 0, 0, 2, 0, 8, 0, 2, 0, 0, 0),
        )
        assertTrue(response is RdcleanPath.Negotiation.Response)
        assertEquals(2, (response as RdcleanPath.Negotiation.Response).selectedProtocol)

        val failure = RdcleanPath.parseNegotiation(
            byteArrayOf(3, 0, 0, 19, 14, 0xD0.toByte(), 0, 0, 0, 0, 0, 3, 0, 8, 0, 5, 0, 0, 0),
        )
        assertTrue(failure is RdcleanPath.Negotiation.Failure)
        assertEquals(5, (failure as RdcleanPath.Negotiation.Failure).failureCode)
    }

    @Test
    fun parseDestinationConYSinPuerto() {
        assertEquals("pc.local" to 3389, RdcleanPath.parseDestination("pc.local"))
        assertEquals("pc.local" to 3390, RdcleanPath.parseDestination("pc.local:3390"))
        assertEquals("::1" to 3389, RdcleanPath.parseDestination("[::1]:3389"))
    }
}
