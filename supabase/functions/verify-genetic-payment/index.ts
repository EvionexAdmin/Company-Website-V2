// verify-genetic-payment
//
// Verifies a Razorpay payment for the genetic test (guest flow, no account),
// marks the matching `genetic_requests` row paid and emails the Evionex team
// through Resend so they can schedule the sample collection.
//
// Deploy: supabase functions deploy verify-genetic-payment --project-ref <ref>
// Secrets: RAZORPAY_KEY_SECRET, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY,
//          RECEIPT_FROM_EMAIL (optional), ALLOWED_ORIGIN
// @ts-nocheck
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const TO_EMAIL = "evionex.info@gmail.com";
const FROM_EMAIL = Deno.env.get("RECEIPT_FROM_EMAIL") || "Evio Life <receipts@evionex.com>";

function buildAllowedOrigins() {
    const configuredOrigin = Deno.env.get("ALLOWED_ORIGIN") || "https://www.evionex.com";
    const allowedOrigins = new Set<string>([
        configuredOrigin,
        "http://localhost:5173",
        "http://localhost:3000",
    ]);
    try {
        const parsed = new URL(configuredOrigin);
        if (parsed.hostname.startsWith("www.")) {
            allowedOrigins.add(`${parsed.protocol}//${parsed.hostname.replace(/^www\./, "")}`);
        } else {
            allowedOrigins.add(`${parsed.protocol}//www.${parsed.hostname}`);
        }
    } catch {
        // Ignore malformed ALLOWED_ORIGIN.
    }
    return { productionOrigin: configuredOrigin, allowedOrigins };
}

const { productionOrigin: PRODUCTION_ORIGIN, allowedOrigins: ALLOWED_ORIGINS } = buildAllowedOrigins();

function getCorsHeaders(req: Request) {
    const origin = req.headers.get("Origin") || "";
    const allowedOrigin = ALLOWED_ORIGINS.has(origin) ? origin : PRODUCTION_ORIGIN;
    return {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Max-Age": "86400",
    };
}

function json(status: number, data: unknown, corsHeaders: Record<string, string>) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
}

Deno.serve(async (req: Request) => {
    const corsHeaders = getCorsHeaders(req);
    if (req.method === "OPTIONS") {
        return new Response("ok", { headers: corsHeaders });
    }

    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, request_id } =
            await req.json();

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !request_id) {
            return json(400, { error: "Missing required fields." }, corsHeaders);
        }

        const razorpayKeySecret =
            Deno.env.get("RAZORPAY_KEY_SECRET") || Deno.env.get("VITE_RAZORPAY_KEY_SECRET");
        if (!razorpayKeySecret) {
            return json(500, { error: "Payment verification is not configured on the server." }, corsHeaders);
        }

        // ── Verify signature: hmac_sha256(order_id + "|" + payment_id, secret) ──
        const message = `${razorpay_order_id}|${razorpay_payment_id}`;
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey(
            "raw",
            encoder.encode(razorpayKeySecret),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
        );
        const signatureBytes = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
        const generatedSignature = Array.from(new Uint8Array(signatureBytes))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        const isValid = generatedSignature === razorpay_signature;

        const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
        const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

        const { error: paymentError } = await supabase.from("payments").insert({
            razorpay_payment_id,
            razorpay_order_id,
            razorpay_signature,
            verified: isValid,
        });
        if (paymentError) console.error("Payment insert error:", paymentError);

        await supabase.from("orders").update({
            status: isValid ? "paid" : "failed",
            updated_at: new Date().toISOString(),
        }).eq("razorpay_order_id", razorpay_order_id);

        // Pull the workflow row so the email has full context.
        const { data: requestRow } = await supabase
            .from("genetic_requests")
            .select("*")
            .eq("id", request_id)
            .maybeSingle();

        if (!isValid) {
            return json(400, { verified: false, error: "Payment signature verification failed." }, corsHeaders);
        }

        await supabase.from("genetic_requests").update({
            payment_status: "paid",
            razorpay_payment_id,
            updated_at: new Date().toISOString(),
        }).eq("id", request_id);

        // Notify the team.
        const kind = (requestRow as { kind?: string } | null)?.kind || "order";
        const rupees = kind === "genetic_home" ? 26000 : 19500;
        const name = (requestRow as { full_name?: string } | null)?.full_name || "";
        const email = (requestRow as { email?: string } | null)?.email || "";
        const html = `
        <h2 style="margin:0 0 8px">Genetic test payment received</h2>
        <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Request</b></td><td>${request_id}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Kind</b></td><td>${kind}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Name</b></td><td>${name}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Email</b></td><td>${email}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Phone</b></td><td>${(requestRow as { phone?: string } | null)?.phone ?? "-"}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Order</b></td><td>${razorpay_order_id}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Payment</b></td><td>${razorpay_payment_id}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Amount</b></td><td>Rs ${rupees}</td></tr>
        </table>`;
        try {
            const res = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${Deno.env.get("RESEND_API_KEY")}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    from: FROM_EMAIL,
                    to: [TO_EMAIL],
                    subject: `Genetic test paid: ${kind} - ${name || email || request_id}`,
                    html,
                }),
            });
            if (!res.ok) console.error("Resend failed:", res.status, await res.text());
        } catch (mailError) {
            console.error("Email error:", mailError);
        }

        return json(200, { verified: true, payment_id: razorpay_payment_id }, corsHeaders);
    } catch (error) {
        console.error("verify-genetic-payment error:", error);
        return json(500, { error: "An internal error occurred. Please try again." }, corsHeaders);
    }
});
