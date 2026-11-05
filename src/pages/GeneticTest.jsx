import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { supabaseEviolife } from '../lib/supabaseEviolife'

const SUPABASE_FUNCTIONS_URL = `${import.meta.env.VITE_EVIOLIFE_SUPABASE_URL}/functions/v1`

const TRF_URL = '/Mol-TRF-A4-Nov-25.pdf'

/** Fixed INR prices (paise mirror the Edge Function, which decides itself). */
const PRICES = { genetic_trf: '₹19,500', genetic_home: '₹26,000' }

const KIND_TITLES = { genetic_home: 'Home blood collection', genetic_trf: 'Doctor route (TRF upload)' }

function loadRazorpayScript() {
    return new Promise((resolve) => {
        if (window.Razorpay) return resolve(true)
        const script = document.createElement('script')
        script.src = 'https://checkout.razorpay.com/v1/checkout.js'
        script.onload = () => resolve(!!window.Razorpay)
        script.onerror = () => resolve(false)
        document.body.appendChild(script)
    })
}

export default function GeneticTest() {
    const [searchParams] = useSearchParams()
    const via = searchParams.get('via') || null
    const [region, setRegion] = useState('india')

    /* ───── shared form state ───── */
    const [kind, setKind] = useState('genetic_trf')
    const [form, setForm] = useState({
        full_name: '', email: '', phone: '', dob: '', address: '', city: '', state: '', pincode: '',
        country: 'India', profession: '', reason: '', preferred_date: '', preferred_slot: '',
        doctor_name: via || '', doctor_clinic: '', notes: '',
    })
    const [file, setFile] = useState(null)
    const [status, setStatus] = useState('idle') // idle | submitting | uploaded | paying | paid | error
    const [message, setMessage] = useState('')
    const [paid, setPaid] = useState(false)

    const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }))

    const canSubmit = useMemo(() => {
        const baseOk = form.full_name.trim() && form.email.trim() && form.phone.trim()
        if (kind === 'genetic_home') {
            return !!(baseOk && form.address.trim() && form.city.trim() && form.pincode.trim() && form.reason.trim())
        }
        return !!(baseOk && form.doctor_name.trim() && file)
    }, [kind, form, file])

    /* ───── submission: store the request, upload the TRF, then pay ───── */
    const submitThenPay = async () => {
        if (kind === 'genetic_trf' && file && file.size > 15 * 1024 * 1024) {
            setStatus('error')
            setMessage('Please upload the TRF as a PDF under 15 MB.')
            return
        }
        setStatus('submitting')
        setMessage('Saving your details...')

        try {
            const row = {
                kind, full_name: form.full_name.trim(), email: form.email.trim(), phone: form.phone.trim(),
                dob: form.dob || null, address: form.address.trim() || null, city: form.city.trim() || null,
                state: form.state.trim() || null, pincode: form.pincode.trim() || null, country: form.country.trim(),
                profession: form.profession.trim() || null, reason: form.reason.trim() || null,
                preferred_date: form.preferred_date || null, preferred_slot: form.preferred_slot.trim() || null,
                doctor_name: form.doctor_name.trim() || null, doctor_clinic: form.doctor_clinic.trim() || null,
                notes: form.notes.trim() || null, via: via || null, region,
                payment_status: 'submitted',
            }
            const { data: inserted, error: insertError } = await supabaseEviolife
                .from('genetic_requests').insert(row).select('id').single()
            if (insertError || !inserted) throw new Error(insertError?.message || 'Could not save the request.')

            const requestId = inserted.id

            if (kind === 'genetic_trf' && file) {
                setStatus('submitting')
                setMessage('Uploading the TRF form...')
                const path = `trf/${requestId}/${file.name.replace(/[^\w.\-]+/g, '_')}`
                const { error: uploadError } = await supabaseEviolife.storage
                    .from('genetic-trf').upload(path, file, { cacheControl: '3600', upsert: false })
                if (uploadError) throw new Error(uploadError.message)
                const { error: pathError } = await supabaseEviolife
                    .from('genetic_requests').update({ file_path: path, payment_status: 'trf_uploaded', updated_at: new Date().toISOString() })
                    .eq('id', requestId)
                if (pathError) throw new Error(pathError.message)
            }

            // The team hears about the request as it lands (form or TRF upload).
            try {
                await supabaseEviolife.functions.invoke('notify-genetic', {
                    body: { kind, request: { ...row, id: requestId, file_path: kind === 'genetic_trf' ? `trf/${requestId}/` : null } },
                })
            } catch { /* the row is already safe; mail is best effort */ }

            if (region === 'international') {
                // International patients receive a variable-currency invoice by
                // email; the workflow stays the same.
                setPaid(true)
                setStatus('paid')
                setMessage('Request received. Our team will email your secure invoice (USD 500) shortly.')
                return
            }

            setStatus('paying')
            setMessage('Opening the secure payment window...')

            const scriptLoaded = await loadRazorpayScript()
            if (!scriptLoaded || !window.Razorpay) throw new Error('Failed to load the payment gateway.')

            const createRes = await fetch(`${SUPABASE_FUNCTIONS_URL}/create-genetic-order`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    product: kind,
                    request_id: requestId,
                    customer_name: form.full_name.trim(),
                    customer_email: form.email.trim(),
                    customer_phone: form.phone.trim(),
                }),
            })
            const order = await createRes.json()
            if (!createRes.ok) throw new Error(order?.error || 'Could not create the payment order.')

            await new Promise((resolve, reject) => {
                const rzp = new window.Razorpay({
                    key: order.key_id,
                    order_id: order.id,
                    amount: order.amount,
                    currency: order.currency,
                    name: 'Evionex',
                    description: KIND_TITLES[kind],
                    image: 'https://www.evionex.com/favicon.ico',
                    prefill: {
                        name: form.full_name.trim(),
                        email: form.email.trim(),
                        contact: form.phone.trim(),
                    },
                    theme: { color: '#0d9488' },
                    modal: { ondismiss: () => reject(new Error('Payment window closed.')) },
                    handler: async (response) => {
                        try {
                            const verifyRes = await fetch(`${SUPABASE_FUNCTIONS_URL}/verify-genetic-payment`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ ...response, request_id: requestId }),
                            })
                            const verify = await verifyRes.json()
                            if (!verifyRes.ok || !verify?.verified) {
                                throw new Error(verify?.error || 'Payment verification failed.')
                            }
                            resolve(null)
                        } catch (err) {
                            reject(err)
                        }
                    },
                })
                rzp.on('payment.failed', (resp) => reject(new Error(resp?.error?.description || 'Payment failed.')))
                rzp.open()
            })

            setPaid(true)
            setStatus('paid')
            setMessage('Payment received. We will coordinate the sample collection and email you the updates.')
        } catch (err) {
            setStatus('error')
            setMessage(err?.message || 'Something went wrong. Please try again.')
        }
    }

    return (
        <div className="min-h-screen bg-slate-50 py-10">
            <div className="mx-auto max-w-4xl px-4">
                <p className="text-center text-xs font-black uppercase tracking-[0.3em] text-teal-600">Evio Life · Genetic Screening</p>
                <h1 className="mt-2 text-center text-3xl font-black uppercase italic tracking-tighter text-slate-900 sm:text-4xl">
                    Genetic Risk Assessment
                </h1>
                <p className="mx-auto mt-3 max-w-2xl text-center text-sm text-slate-600 leading-relaxed">
                    Whole exome sequencing for 6,000+ inherited conditions, reviewed by a geneticist and delivered to you or your doctor.
                    The same workflow applies everywhere: a medical request comes in, the sample is collected, our lab analyses it, the results go back.
                </p>

                {/* Country switch changes price and collection style, not the flow */}
                <div className="mt-6 flex justify-center gap-2">
                    {(['india', 'international']).map((r) => (
                        <button key={r} onClick={() => setRegion(r)}
                            className={`rounded-full px-5 py-2 text-sm font-black uppercase tracking-wide transition ${region === r ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 border border-slate-200 hover:border-slate-400'}`}>
                            {r === 'india' ? '🇮🇳 India' : '🌍 International'}
                        </button>
                    ))}
                </div>

                {/* ── Workflow explainer ── */}
                <div className="mt-8 grid grid-cols-1 gap-6 sm:grid-cols-2">
                    <div className="rounded-3xl border border-slate-200 bg-white p-6">
                        <p className="text-xs font-black uppercase tracking-widest text-teal-600 mb-3">How it works</p>
                        <p className="text-sm text-slate-600 leading-relaxed">
                            {region === 'india'
                                ? (
                                    <>
                                        For India you can go through your doctor or pick home collection.
                                        Through a doctor, you fill the <b>Mol TRF</b> test requisition form, your doctor confirms it, we collect
                                        the blood from the clinic or from you, and the report reaches both of you.
                                        With <b>home collection</b> our phlebotomist comes to your address instead, and the price becomes ₹26,000.
                                    </>
                                ) : (
                                    <>
                                        For everywhere outside India, a <b>certified doctor</b> starts the process: you ask for the test,
                                        the doctor fills the <b>Mol TRF</b> form and collects your blood at their clinic.
                                        We pick the sample up from the doctor, run the analysis and send the results back.
                                    </>
                                )}
                        </p>
                        <ul className="mt-4 space-y-2 text-sm text-slate-700">
                            {(region === 'india'
                                ? [
                                    'Download and fill the Mol TRF form, or book home collection in the request form',
                                    'Pay securely online: ₹19,500 through a doctor, ₹26,000 with home collection',
                                    'We collect: from your doctor, or at your door',
                                    'Within the agreed cycle you or your doctor receive the full analysis',
                                ]
                                : [
                                    'Request the test from your doctor',
                                    'Fill and get the Mol TRF form signed by the doctor',
                                    'Upload the TRF here and our team emails you a secure invoice for USD 500',
                                    'We pick the sample up from the clinic and return the analysis',
                                ]).map((s, i) => (
                                    <li key={i} className="flex gap-2"><span className="text-teal-600 font-black">{i + 1}.</span>{s}</li>
                                ))}
                        </ul>
                    </div>

                    <div className="rounded-3xl border border-slate-200 bg-gradient-to-br from-teal-50 to-white p-6">
                        <p className="text-xs font-black uppercase tracking-widest text-teal-600 mb-3">Pricing</p>
                        <div className="flex items-end gap-3">
                            <p className="text-4xl font-black tracking-tighter text-slate-900">
                                {region === 'india' ? PRICES.genetic_trf : '$500'}
                            </p>
                            <p className="pb-2 text-xs text-slate-500">{region === 'india' ? 'through your doctor' : 'USD, invoiced after review'}</p>
                        </div>
                        {region === 'india' && (
                            <p className="mt-2 text-sm text-slate-600">Home blood collection: <b>{PRICES.genetic_home}</b> total.</p>
                        )}
                        {via && (
                            <p className="mt-3 rounded-xl bg-teal-100 px-3 py-2 text-xs font-bold text-teal-800">
                                Referred by {via}. Your request will be linked to their clinic.
                            </p>
                        )}
                        <a href={TRF_URL} download
                            className="mt-4 block rounded-xl bg-slate-900 px-4 py-2.5 text-center text-sm font-black uppercase tracking-wide text-white hover:bg-slate-800">
                            ⬇ Download the Mol TRF form
                        </a>
                        <p className="mt-2 text-[11px] text-slate-500">Molecular test requisition form · A4 · November 25 version</p>
                    </div>
                </div>

                {/* ── Request form ── */}
                <div className="mt-8 rounded-3xl border border-slate-200 bg-white p-6 sm:p-8">
                    <p className="text-xs font-black uppercase tracking-widest text-teal-600 mb-1">Request form</p>
                    <p className="mb-4 text-sm text-slate-600">
                        Fill this once. Your details travel with the sample and the report.
                    </p>

                    {region === 'india' && (
                        <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {(['genetic_trf', 'genetic_home']).map((k) => (
                                <button key={k} onClick={() => setKind(k)}
                                    className={`rounded-2xl border-2 p-4 text-left transition ${kind === k ? 'border-teal-600 bg-teal-50' : 'border-slate-200 hover:border-slate-300'}`}>
                                    <p className="font-black text-slate-800">{KIND_TITLES[k]}</p>
                                    <p className="text-xs text-slate-500 mt-1">{k === 'genetic_trf' ? 'Your doctor collects the blood' : 'We come to your address'} · {PRICES[k]}</p>
                                </button>
                            ))}
                        </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="text-xs font-bold text-slate-700">Full name *
                            <input value={form.full_name} onChange={set('full_name')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">Email *
                            <input value={form.email} onChange={set('email')} type="email" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">Phone *
                            <input value={form.phone} onChange={set('phone')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">Date of birth
                            <input value={form.dob} onChange={set('dob')} type="date" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700 sm:col-span-2">Address *
                            <input value={form.address} onChange={set('address')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">City
                            <input value={form.city} onChange={set('city')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">State
                            <input value={form.state} onChange={set('state')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">PIN code
                            <input value={form.pincode} onChange={set('pincode')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">Country
                            <input value={form.country} onChange={set('country')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        <label className="text-xs font-bold text-slate-700">Profession / field
                            <input value={form.profession} onChange={set('profession')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        {kind === 'genetic_home' && (
                            <>
                                <label className="text-xs font-bold text-slate-700">Preferred collection date
                                    <input value={form.preferred_date} onChange={set('preferred_date')} type="date" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                                <label className="text-xs font-bold text-slate-700">Preferred time window
                                    <input value={form.preferred_slot} onChange={set('preferred_slot')} placeholder="e.g. 9 to 11 AM" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            </>
                        )}
                        <label className="text-xs font-bold text-slate-700 sm:col-span-2">
                            {kind === 'genetic_home' ? 'Why are you taking this test? *' : 'Why are you taking this test?'}
                            <textarea value={form.reason} onChange={set('reason')} rows={3} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        {kind === 'genetic_trf' && (
                            <>
                                <label className="text-xs font-bold text-slate-700">{via ? 'Your doctor (referred)' : 'Doctor / clinic that will collect the blood *'}
                                    <input value={form.doctor_name} onChange={set('doctor_name')} disabled={!!via} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" /></label>
                                <label className="text-xs font-bold text-slate-700">Clinic / hospital name
                                    <input value={form.doctor_clinic} onChange={set('doctor_clinic')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                                <label className="text-xs font-bold text-slate-700 sm:col-span-2">
                                    Upload the filled Mol TRF form (PDF) *
                                    <input type="file" accept=".pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                                        className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" />
                                </label>
                            </>
                        )}
                        <label className="text-xs font-bold text-slate-700 sm:col-span-2">Anything else we should know
                            <textarea value={form.notes} onChange={set('notes')} rows={2} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                    </div>

                    <button onClick={submitThenPay} disabled={!canSubmit || status === 'submitting' || status === 'paying' || paid}
                        className={`mt-5 w-full rounded-2xl px-6 py-4 text-sm font-black uppercase tracking-widest text-white transition ${canSubmit && !paid ? 'bg-teal-600 hover:bg-teal-700' : 'bg-slate-300 cursor-not-allowed'}`}>
                        {paid ? 'Submitted ✓' :
                            region === 'international' ? 'Submit request' :
                                !canSubmit ? (kind === 'genetic_trf' ? 'Fill the form and attach the TRF' : 'Fill every field marked *') :
                                    status === 'submitting' ? 'Submitting...' :
                                        status === 'paying' ? 'Processing payment...' :
                                            `Submit and pay ${region === 'india' ? PRICES[kind] : ''}`}
                    </button>

                    {message && (
                        <p className={`mt-3 rounded-xl px-4 py-3 text-sm ${status === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-teal-50 text-teal-800'}`}>{message}</p>
                    )}
                    {status === 'error' && (
                        <button onClick={() => setStatus((s) => 'idle')} className="mt-2 text-xs font-bold text-teal-700 underline">Try again</button>
                    )}
                </div>

                <div className="mt-6 text-center text-xs text-slate-400 pb-6">
                    Questions? <Link to="/contact" className="font-bold text-teal-600 underline">Contact us</Link> ·
                    Doctors: <Link to="/genetic-doctor" className="font-bold text-teal-600 underline">register to offer this test</Link>
                </div>
            </div>
        </div>
    )
}
