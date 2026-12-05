import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowRight, Loader2 } from 'lucide-react';
import { apiFetch } from '../../shared/api.js';

const TRIAL_PRICE_PAISE = 100;

function hostedCheckoutUrl(value) {
  const url = new URL(value);
  if (url.origin !== 'https://rzp.io' || url.username || url.password) {
    throw new Error('Unexpected Razorpay checkout URL');
  }
  return url.href;
}

export default function MembershipCheckout({ returningFromPayment, refreshSession }) {
  const navigate = useNavigate();
  const [checkout, setCheckout] = useState('loading');
  const [testMode, setTestMode] = useState(false);
  const [action, setAction] = useState(returningFromPayment ? 'status' : null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const requestInProgress = useRef(false);
  const returnChecked = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function loadOptions() {
      try {
        const response = await apiFetch('/api/payment/membership/options', { signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted) return;
        const ready = response.ok && data.success === true &&
          data.checkoutAvailable === true && data.trialPricePaise === TRIAL_PRICE_PAISE;
        setTestMode(ready && data.checkoutMode === 'test');
        setCheckout(ready ? 'ready' : 'unavailable');
      } catch {
        if (!controller.signal.aborted) setCheckout('unavailable');
      }
    }
    void loadOptions();
    return () => controller.abort();
  }, []);

  const runPaymentAction = useCallback(async (nextAction) => {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    setAction(nextAction);
    setError('');
    const checking = nextAction === 'status';
    const fallback = checking
      ? 'Unable to check payment status. Please try again.'
      : 'Unable to open Razorpay checkout. Please try again.';

    try {
      const response = await apiFetch(`/api/payment/membership/${nextAction}`, {
        method: 'POST',
        timeoutMs: 25000
      });
      const data = await response.json();
      if (!mounted.current) return;

      if (!response.ok || data.success !== true) {
        if (!checking && response.status === 503) {
          setCheckout('unavailable');
        } else {
          setError(data.message || fallback);
        }
        return;
      }

      if (data.active === true) {
        await refreshSession();
        if (mounted.current) navigate('/complete-profile', { replace: true });
        return;
      }

      if (checking) {
        setStatus(data.paid ? 'paid' : data.pending ? 'pending' : 'inactive');
        return;
      }

      window.location.assign(hostedCheckoutUrl(data.checkoutUrl));
    } catch {
      if (mounted.current) setError(fallback);
    } finally {
      requestInProgress.current = false;
      if (mounted.current) setAction(null);
    }
  }, [navigate, refreshSession]);

  useEffect(() => {
    if (returningFromPayment && !returnChecked.current) {
      returnChecked.current = true;
      void runPaymentAction('status');
    }
  }, [returningFromPayment, runPaymentAction]);

  return (
    <div className="min-h-[calc(100vh-5rem)] bg-slate-950 flex items-start sm:items-center justify-center px-4 py-6 sm:py-12">
      <main className="account-panel w-full max-w-lg bg-slate-900 border border-amber-500/30 rounded-2xl p-5 sm:p-8 shadow-2xl">
        <h1 className="text-2xl sm:text-3xl font-bold text-white mb-2">Workshop membership</h1>
        <p className="text-sm text-slate-600 mb-5">List your workshop and receive customer quote requests.</p>

        <section aria-labelledby="trial-offer" className="mb-5 rounded-xl border border-slate-700 p-4">
          <h2 id="trial-offer" className="text-white font-bold text-xl! mb-2">Trial offer</h2>
          <p className="flex flex-wrap items-baseline gap-3">
            <span className="sr-only">Reference price</span>
            <s className="text-lg text-slate-600 decoration-2">₹1,999</s>
            <span className="text-sm text-slate-700"><strong className="text-2xl text-slate-900">₹1</strong> today</span>
          </p>
        </section>

        <p className="text-sm text-slate-600 mb-4">Pay once to activate the trial. Monthly or annual plans may be offered later, with no automatic charges.</p>

        {testMode && (
          <p className="mb-4 text-sm text-slate-600">Razorpay is in Test Mode. Choose Netbanking in checkout to simulate a payment. UPI QR payments require Live Mode.</p>
        )}

        <button
          type="button"
          onClick={() => runPaymentAction('checkout')}
          disabled={checkout !== 'ready' || action !== null}
          className="w-full bg-amber-500 hover:bg-amber-400 text-slate-950 py-3.5 px-4 rounded-xl font-bold transition flex items-center justify-center gap-2 disabled:opacity-60"
        >
          {action === 'checkout' ? (
            <><Loader2 aria-hidden="true" className="animate-spin" size={18} /> Opening Razorpay…</>
          ) : (
            <>Pay ₹1 with Razorpay <ArrowRight aria-hidden="true" size={18} /></>
          )}
        </button>

        <div role="status" className="text-sm text-slate-600">
          {checkout === 'loading' && <p className="mt-3">Checking checkout availability…</p>}
          {checkout === 'unavailable' && <p className="mt-3">Razorpay checkout is currently unavailable. Please try again later.</p>}
          {action === 'status' && <p className="mt-3">Checking your payment…</p>}
          {status === 'pending' && <p className="mt-3">Your payment is awaiting confirmation. If you already paid, check again in a moment.</p>}
          {status === 'inactive' && <p className="mt-3">No trial payment has been confirmed for this account.</p>}
          {status === 'paid' && <p className="mt-3">Your payment was received. Check again in a moment for trial activation.</p>}
        </div>

        {error && (
          <p role="alert" className="mt-3 flex items-start gap-2 text-red-700 text-sm">
            <AlertCircle aria-hidden="true" size={16} className="shrink-0 mt-0.5" />
            {error}
          </p>
        )}

        {(checkout === 'ready' || returningFromPayment) && (
          <button
            type="button"
            onClick={() => runPaymentAction('status')}
            disabled={action !== null}
            className="mt-2 py-2.5 rounded-lg text-sm font-semibold text-slate-600 hover:text-slate-800 disabled:opacity-60"
          >
            Check payment status
          </button>
        )}
      </main>
    </div>
  );
}
