// create-genetic-order
//
// Creates a Razorpay order for the genetic test. This flow is open to guests
// (the patient is usually not a portal account), so the amount is always
// resolved on the server from a fixed product map and the request row must
// already exist in `genetic_requests` (the form or TRF upload came first).
//
// Deploy: supabase functions deploy create-genetic-order --project-ref <ref>
// Secrets: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, SUPABASE_SERVICE_ROLE_KEY,
//          ALLOWED_ORIGIN
// @ts-nocheck
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// --- Security: Restrict CORS to explicit origins only ---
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

/** Fixed server-side prices (paise). The browser never sends an amount. */
const GENETIC_PRODUCTS: Record<string, { name: string; amount: number }> = {
    genetic_trf: { name: "Genetic Test (through your doctor)", amount: 1950000 },
    genetic_home: { name: "Genetic Test (home blood collection)", amount: 2600000 },
};

Deno.serve(async (req: Request) => {
    const corsHeaders = getCorsHeaders(req);
    if (req.method === "OPTIONS") {
        return new Response("ok", { headers: corsHeaders });
    }

    try {
        const { product, request_id, customer_name, customer_email, customer_phone } = await req.json();

        const plan = GENETIC_PRODUCTS[product];
        if (!plan) {
            return new Response(JSON.stringify({ error: "Unknown product." }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
        }
        if (!request_id || typeof request_id !== "string" || request_id.length > 64) {
            return new Response(JSON.stringify({ error: "The request form must be submitted before payment." }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
        }

        const razorpayKeyId =
            Deno.env.get("RAZORPAY_KEY_ID") || Deno.env.get("VITE_RAZORPAY_KEY_ID");
        const razorpayKeySecret =
            Deno.env.get("RAZORPAY_KEY_SECRET") || Deno.env.get("VITE_RAZORPAY_KEY_SECRET");
        if (!razorpayKeyId || !razorpayKeySecret) {
            return new Response(JSON.stringify({ error: "Payment gateway is not configured on the server." }), {
                status: 500,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
        }

        const receipt = `gen_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

        const razorpayResponse = await fetch("https://api.razorpay.com/v1/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Basic " + btoa(`${razorpayKeyId}:${razorpayKeySecret}`),
            },
            body: JSON.stringify({
                amount: plan.amount,
                currency: "INR",
                receipt,
                notes: {
                    plan_name: product,
                    request_id,
                    customer_name: customer_name || "",
                    customer_email: customer_email || "",
                    customer_phone: customer_phone || "",
                },
            }),
        });

        if (!razorpayResponse.ok) {
            const errorData = await razorpayResponse.json();
            console.error("Razorpay API error:", errorData);
            return new Response(JSON.stringify({ error: `Payment gateway error: ${errorData?.error?.description || "Unable to create order"}` }), {
                status: 502,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
        }

        const order = await razorpayResponse.json();

        const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
        const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
        const supabase = createClient(supabaseUrl, supabaseServiceKey);

        // Store the order so verification can tie it back to the request.
        const { error: dbError } = await supabase.from("orders").insert({
            razorpay_order_id: order.id,
            amount: order.amount,
            currency: order.currency,
            plan_name: product,
            status: "created",
            customer_name: customer_name || null,
            customer_email: customer_email || null,
            receipt,
        });
        if (dbError) console.error("Database insert error:", dbError);

        // Link the order to the workflow request row.
        await supabase.from("genetic_requests").update({
            order_id: order.id,
            payment_status: "order_created",
            updated_at: new Date().toISOString(),
        }).eq("id", request_id);

        return new Response(JSON.stringify({
            id: order.id,
            amount: order.amount,
            currency: order.currency,
            key_id: razorpayKeyId,
        }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    } catch (error) {
        console.error("create-genetic-order error:", error);
        return new Response(JSON.stringify({ error: "An internal error occurred. Please try again." }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }
});
