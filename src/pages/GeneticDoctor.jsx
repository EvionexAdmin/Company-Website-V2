import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabaseEviolife } from '../lib/supabaseEviolife'
import QRCode from 'qrcode'

/**
 * Doctor registration for the genetic test.
 *
 * The doctor fills one form, gets a referral code and a QR code patients can
 * scan, and the patient lands on the genetic-test page pre-linked to this
 * clinic where they complete the request and payment.
 */

export default function GeneticDoctor() {
    const [form, setForm] = useState({
        full_name: '', email: '', phone: '', doctor_reg_number: '',
        doctor_clinic: '', city: '', country: 'India', notes: '',
    })
    const [status, setStatus] = useState('idle') // idle | submitting | done | error
    const [message, setMessage] = useState('')
    const [code, setCode] = useState(null)
    const [qrDataUrl, setQrDataUrl] = useState(null)

    const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }))

    const canSubmit = form.full_name.trim() && form.email.trim() && form.phone.trim() &&
        form.doctor_reg_number.trim() && form.doctor_clinic.trim()

    const myUrl = code ? `https://www.evionex.com/#/genetic-test?via=${code}` : null

    useEffect(() => {
        if (!myUrl) { setQrDataUrl(null); return }
        QRCode.toDataURL(myUrl, { width: 320, margin: 2, color: { dark: '#0f172a', light: '#ffffff' } })
            .then(setQrDataUrl).catch(() => setQrDataUrl(null))
    }, [myUrl])

    const submit = async () => {
        setStatus('submitting')
        setMessage('')
        try {
            const baseForm = {
                kind: 'doctor_registration',
                ...form,
                region: form.country.trim().toLowerCase() === 'india' ? 'india' : 'international',
                payment_status: 'not_applicable',
            }
            const { data: inserted, error } = await supabaseEviolife
                .from('genetic_requests').insert(baseForm).select('id').single()
            if (error || !inserted) throw new Error(error?.message || 'Could not save the registration.')

            // Short, shareable referral code for the QR.
            const code = `DR${inserted.id.substring(0, 8).toUpperCase().replace(/[^A-Z0-9]/g, '')}`
            await supabaseEviolife.from('genetic_requests').update({
                via: code, updated_at: new Date().toISOString(),
            }).eq('id', inserted.id)

            try {
                await supabaseEviolife.functions.invoke('notify-genetic', {
                    body: { kind: 'doctor_registration', request: { ...baseForm, id: inserted.id, via: code } },
                })
            } catch { /* mail is best effort */ }

            setCode(code)
            setStatus('done')
            setMessage('Registered. Share your QR or referral code with patients.')
        } catch (err) {
            setStatus('error')
            setMessage(err?.message || 'Something went wrong. Please try again.')
        }
    }

    return (
        <div className="min-h-screen bg-slate-50 py-10">
            <div className="mx-auto max-w-3xl px-4">
                <p className="text-center text-xs font-black uppercase tracking-[0.3em] text-teal-600">Evio Life · For Doctors</p>
                <h1 className="mt-2 text-center text-3xl font-black uppercase italic tracking-tighter text-slate-900">
                    Offer the Genetic Screening
                </h1>
                <p className="mx-auto mt-3 max-w-xl text-center text-sm text-slate-600 leading-relaxed">
                    Register once and receive a referral code with a QR. Patients scan it, fill the test request
                    linked to your clinic, pay, and we arrange the collection and the analysis.
                </p>

                {status === 'done' && code ? (
                    <div className="mt-8 rounded-3xl border border-teal-200 bg-white p-6 text-center">
                        <p className="text-xs font-black uppercase tracking-widest text-teal-600 mb-3">Your referral QR</p>
                        {qrDataUrl ? (
                            <img src={qrDataUrl} alt="Referral QR code" className="mx-auto rounded-2xl border border-slate-200" width={280} height={280} />
                        ) : (
                            <p className="text-sm text-slate-500">Generating QR...</p>
                        )}
                        <p className="mt-4 text-2xl font-black tracking-widest text-slate-900">{code}</p>
                        <p className="mt-1 text-xs text-slate-500">Patients open: www.evionex.com/#/genetic-test?via={code}</p>
                        <p className="mt-4 rounded-xl bg-teal-50 px-4 py-3 text-sm text-teal-800">
                            When a patient pays or uploads their Mol TRF, our team is notified at evionex.info@gmail.com
                            and will coordinate the collection with your clinic.
                        </p>
                        <p className="mt-3 text-sm">
                            <a href={myUrl} target="_blank" rel="noreferrer" className="font-bold text-teal-600 underline">Open the patient form</a>
                            {' '}·{' '}
                            <button onClick={() => navigator.clipboard?.writeText(myUrl).catch(() => {})} className="font-bold text-teal-600 underline">Copy link</button>
                            {' '}·{' '}
                            <button onClick={() => { setStatus('idle'); setCode(null); setMessage('') }} className="font-bold text-teal-600 underline">Register another doctor</button>
                        </p>
                    </div>
                ) : (
                    <div className="mt-8 rounded-3xl border border-slate-200 bg-white p-6 sm:p-8">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label className="text-xs font-bold text-slate-700">Doctor name *
                                <input value={form.full_name} onChange={set('full_name')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">Medical registration number *
                                <input value={form.doctor_reg_number} onChange={set('doctor_reg_number')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">Clinic / hospital *
                                <input value={form.doctor_clinic} onChange={set('doctor_clinic')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">Email *
                                <input value={form.email} onChange={set('email')} type="email" className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">Phone *
                                <input value={form.phone} onChange={set('phone')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">City
                                <input value={form.city} onChange={set('city')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700">Country
                                <input value={form.country} onChange={set('country')} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                            <label className="text-xs font-bold text-slate-700 sm:col-span-2">Anything we should know
                                <textarea value={form.notes} onChange={set('notes')} rows={2} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" /></label>
                        </div>
                        <button onClick={submit} disabled={!canSubmit || status === 'submitting'}
                            className={`mt-5 w-full rounded-2xl px-6 py-4 text-sm font-black uppercase tracking-widest text-white transition ${canSubmit ? 'bg-teal-600 hover:bg-teal-700' : 'bg-slate-300 cursor-not-allowed'}`}>
                            {status === 'submitting' ? 'Registering...' : 'Register and get my QR code'}
                        </button>
                        {message && (
                            <p className={`mt-3 rounded-xl px-4 py-3 text-sm ${status === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-teal-50 text-teal-800'}`}>{message}</p>
                        )}
                    </div>
                )}

                <div className="mt-6 text-center text-xs text-slate-400 pb-6">
                    Patient? <Link to="/genetic-test" className="font-bold text-teal-600 underline">Open the test request page</Link>
                </div>
            </div>
        </div>
    )
}

