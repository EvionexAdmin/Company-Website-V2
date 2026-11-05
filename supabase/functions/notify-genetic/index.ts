// notify-genetic
//
// Emails evionex.info@gmail.com whenever someone submits a genetic test
// request: a home blood collection booking, a filled Mol TRF upload through
// their doctor, or a doctor registration. Publicly callable (guests are not
// portal accounts); the row is already stored by the page, this only fires
// the email.
//
// Deploy: supabase functions deploy notify-genetic --project-ref <ref>
// Secrets: RESEND_API_KEY, RECEIPT_FROM_EMAIL (optional), ALLOWED_ORIGIN
// @ts-nocheck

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

function esc(value: unknown) {
    return String(value ?? "-")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const KIND_TITLES: Record<string, string> = {
    genetic_home: "Home blood collection booked",
    genetic_trf: "Mol TRF form uploaded (doctor route)",
    doctor_registration: "New doctor registration",
};

Deno.serve(async (req: Request) => {
    const corsHeaders = getCorsHeaders(req);
    if (req.method === "OPTIONS") {
        return new Response("ok", { headers: corsHeaders });
    }

    try {
        const payload = await req.json();
        const row = payload?.request ?? {};
        const kind = payload?.kind || row?.kind || "genetic_request";

        const fields: [string, unknown][] = [
            ["Request ID", row.id],
            ["Name", row.full_name],
            ["Email", row.email],
            ["Phone", row.phone],
            ["Date of birth", row.dob],
            ["Address", row.address],
            ["City", row.city],
            ["State", row.state],
            ["Pin code", row.pincode],
            ["Country", row.country],
            ["Field", row.profession],
            ["Why the test", row.reason],
            ["Preferred date", row.preferred_date],
            ["Preferred slot", row.preferred_slot],
            ["Notes", row.notes],
            ["Referred by", row.doctor_name ? `${row.doctor_name} (${row.doctor_clinic || "clinic"})` : row.via],
            ["Registered medical practitioner / clinic", row.doctor_name],
            ["Doctor registration number", row.doctor_reg_number],
        ];

        const fileSection = row.file_path
            ? `<tr><td align="right" style="padding:6px 12px;color:#666"><b>Uploaded file</b></td><td>${esc(row.file_path)} (storage bucket genetic-trf)</td></tr>`
            : "";

        const rowsHtml = fields
            .filter(([, value]) => value !== null && value !== undefined && value !== "" && value !== "-")
            .map(([label, value]) =>
                `<tr><td align="right" style="padding:6px 12px;color:#666"><b>${esc(label)}</b></td><td>${esc(value)}</td></tr>`)
            .join("\n");

        const html = `
        <h2 style="margin:0 0 8px">${esc(KIND_TITLES[kind] || "Genetic test request")}</h2>
        <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
            ${rowsHtml}
            ${fileSection}
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Payment status</b></td><td>${esc(row.payment_status || "not_paid")}</td></tr>
            <tr><td align="right" style="padding:6px 12px;color:#666"><b>Submitted</b></td><td>${esc(new Date().toISOString())}</td></tr>
        </table>
        <p style="font-family:sans-serif;font-size:12px;color:#888">
            Open the Supabase dashboard to see the row and download any uploaded file:
            table <b>genetic_requests</b>, bucket <b>genetic-trf</b>.
        </p>`;

        const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${Deno.env.get("RESEND_API_KEY")}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: FROM_EMAIL,
                to: [TO_EMAIL],
                subject: `${esc(KIND_TITLES[kind] || "Genetic test request")}: ${esc(row.full_name || row.email || row.id)}`,
                html,
            }),
        });

        if (!res.ok) {
            const body = await res.text();
            console.error("Resend failed:", res.status, body);
            return json(502, { error: "Email delivery failed." }, corsHeaders);
        }
        return json(200, { sent: true }, corsHeaders);
    } catch (error) {
        console.error("notify-genetic error:", error);
        return json(500, { error: "An internal error occurred." }, corsHeaders);
    }
});
