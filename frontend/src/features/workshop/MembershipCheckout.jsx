import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowRight, ExternalLink, Loader2 } from 'lucide-react';
import { apiFetch } from '../../shared/api.js';

const CONTRIBUTION_FALLBACK = {
  minimumContributionPaise: 100,
  checkoutAvailable: false,
  paymentUrl: 'https://razorpay.me/@tameerfabricators9858'
};
const formatRupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2
});

function contributionPaise(value) {
  const amount = value.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return null;
  const [rupees, paise = ''] = amount.split('.');
  const total = Number(rupees + paise.padEnd(2, '0'));
  return Number.isSafeInteger(total) ? total : null;
}

function providerUrl(value, origin) {
  const url = new URL(value);
  if (url.origin !== origin || url.username || url.password) throw new Error('Unexpected Razorpay URL');
  return url.href;
}

export default function MembershipCheckout({ returningFromPayment, refreshSession }) {
  const navigate = useNavigate();
  const [options, setOptions] = useState(null);
  const [amount, setAmount] = useState('');
  const [activatingFree, setActivatingFree] = useState(false);
  const [freeError, setFreeError] = useState('');
  const [action, setAction] = useState(returningFromPayment ? 'status' : null);
  const [paymentStatus, setPaymentStatus] = useState(null);
  const [paymentError, setPaymentError] = useState('');
  const [existingCheckout, setExistingCheckout] = useState(null);
  const mounted = useRef(false);
  const requestInProgress = useRef(false);
  const returnChecked = useRef(false);
  const continuing = useRef(false);
  const minimum = options?.minimumContributionPaise ?? CONTRIBUTION_FALLBACK.minimumContributionPaise;
  const minimumText = formatRupees.format(minimum / 100);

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
        if (!response.ok || data.success !== true) throw new Error('Contribution options unavailable');
        setOptions({
          minimumContributionPaise: Number.isSafeInteger(data.minimumContributionPaise) && data.minimumContributionPaise >= 100
            ? data.minimumContributionPaise
            : CONTRIBUTION_FALLBACK.minimumContributionPaise,
          checkoutAvailable: data.checkoutAvailable === true,
          paymentUrl: data.paymentUrl
            ? providerUrl(data.paymentUrl, 'https://razorpay.me')
            : CONTRIBUTION_FALLBACK.paymentUrl
        });
      } catch {
        if (!controller.signal.aborted) setOptions(CONTRIBUTION_FALLBACK);
      }
    }
    void loadOptions();
    return () => controller.abort();
  }, []);

  const continueOnboarding = useCallback(async () => {
    if (continuing.current) return;
    continuing.current = true;
    try {
      await refreshSession();
      if (mounted.current) navigate('/complete-profile', { replace: true });
    } finally {
      continuing.current = false;
    }
  }, [navigate, refreshSession]);

  const handleFreeTrial = async () => {
    setActivatingFree(true);
    setFreeError('');
    const fallback = 'Unable to start free access. Please try again.';
    try {
      const response = await apiFetch('/api/payment/membership/free', { method: 'POST' });
      const data = await response.json();
      if (!mounted.current) return;
      if (response.ok && data.success === true && data.active === true) {
        await continueOnboarding();
      } else {
        setFreeError(data.message || fallback);
      }
    } catch {
      if (mounted.current) setFreeError(fallback);
    } finally {
      if (mounted.current) setActivatingFree(false);
    }
  };

  const runPaymentAction = useCallback(async (nextAction, amountPaise) => {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    setAction(nextAction);
    setPaymentError('');
    const checking = nextAction === 'status';
    const fallback = checking
      ? 'Unable to check contribution status. Please try again.'
      : 'Unable to open Razorpay checkout. Please try again.';

    try {
      const request = { method: 'POST', timeoutMs: 25000 };
      if (!checking) {
        request.headers = { 'Content-Type': 'application/json' };
        request.body = JSON.stringify({ amountPaise });
      }
      const response = await apiFetch(`/api/payment/membership/${nextAction}`, request);
      const data = await response.json();
      if (!mounted.current) return;

      if (!checking && response.status === 409 && data.checkoutUrl && Number.isSafeInteger(data.amountPaise) && data.amountPaise > 0) {
        setExistingCheckout({
          url: providerUrl(data.checkoutUrl, 'https://rzp.io'),
          amountPaise: data.amountPaise
        });
        return;
      }

      if (!response.ok || data.success !== true) {
        setPaymentError(data.message || fallback);
        if (!checking && response.status === 503) setOptions(CONTRIBUTION_FALLBACK);
        return;
      }

      if (data.active === true && !data.pending) {
        await continueOnboarding();
        return;
      }

      if (checking) {
        setPaymentStatus(data.paid ? 'paid' : data.pending ? 'pending' : 'inactive');
        if (!data.pending) setExistingCheckout(null);
        return;
      }

      window.location.assign(providerUrl(data.checkoutUrl, 'https://rzp.io'));
    } catch {
      if (mounted.current) setPaymentError(fallback);
    } finally {
      requestInProgress.current = false;
      if (mounted.current) setAction(null);
    }
  }, [continueOnboarding]);

  useEffect(() => {
    if (returningFromPayment && !returnChecked.current) {
      returnChecked.current = true;
      void runPaymentAction('status');
    }
  }, [returningFromPayment, runPaymentAction]);

  const handleContribution = (event) => {
    event.preventDefault();
    const amountPaise = contributionPaise(amount);
    if (amountPaise === null || amountPaise < minimum) {
      setPaymentError(`Enter ${minimumText} or more, with up to two decimal places.`);
      return;
    }
    void runPaymentAction('checkout', amountPaise);
  };

  return (
    <div className="min-h-[calc(100vh-5rem)] bg-slate-950 flex items-start sm:items-center justify-center px-4 py-6 sm:py-12">
      <main className="account-panel w-full max-w-xl bg-slate-900 border border-amber-500/30 rounded-2xl p-5 sm:p-8 shadow-2xl">
        <h1 className="text-2xl sm:text-3xl font-bold text-white mb-2">Free early access for dealers</h1>
        <p className="text-slate-600 text-sm mb-5">Set up your workshop listing and receive customer quote requests during early access.</p>

        {freeError && (
          <p role="alert" className="mb-3 flex items-start gap-2 text-red-700 text-sm">
            <AlertCircle aria-hidden="true" size={16} className="shrink-0 mt-0.5" />
            {freeError}
          </p>
        )}
        <button
          type="button"
          onClick={handleFreeTrial}
          disabled={activatingFree || action === 'checkout'}
          className="w-full bg-amber-500 hover:bg-amber-400 text-slate-950 py-3.5 px-4 rounded-xl font-bold transition flex items-center justify-center gap-2 disabled:opacity-60"
        >
          {activatingFree ? (
            <><Loader2 aria-hidden="true" className="animate-spin" size={18} /> Starting free access…</>
          ) : (
            <>Start free trial <ArrowRight aria-hidden="true" size={18} /></>
          )}
        </button>
        <p className="text-slate-600 text-sm mt-3">No payment is required for early access. Monthly or yearly plans may be introduced later. There is no automatic charge.</p>

        <section aria-labelledby="optional-contribution" className="mt-6 pt-5 border-t border-slate-700">
          <h2 id="optional-contribution" className="text-white font-bold text-xl! mb-1">Optional contribution</h2>
          <p className="text-slate-600 text-sm mb-4">If you would like to support the platform, you can contribute any amount of {minimumText} or more.</p>

          <div role="status" className="text-sm text-slate-600">
            {!options && <p className="mb-3">Loading contribution options…</p>}
            {action === 'status' && <p className="mb-3">Checking your contribution…</p>}
            {paymentStatus === 'pending' && (
              <p className="mb-3">Your contribution is awaiting confirmation. If you already paid, check again in a moment.</p>
            )}
            {paymentStatus === 'inactive' && <p className="mb-3">Your contribution has yet to be confirmed.</p>}
            {paymentStatus === 'paid' && <p className="mb-3">Thank you for your contribution.</p>}
          </div>

          {paymentError && (
            <p role="alert" className="mb-3 flex items-start gap-2 text-red-700 text-sm">
              <AlertCircle aria-hidden="true" size={16} className="shrink-0 mt-0.5" />
              {paymentError}
            </p>
          )}

          {existingCheckout ? (
            <div className="bg-slate-950/60 border border-slate-700 rounded-xl p-4">
              <p className="text-sm text-slate-600 mb-3">An open checkout already exists for {formatRupees.format(existingCheckout.amountPaise / 100)}.</p>
              <a
                href={existingCheckout.url}
                className="inline-flex items-center gap-2 text-sm font-semibold text-amber-700 hover:text-amber-500"
              >
                Resume existing contribution <ArrowRight aria-hidden="true" size={16} />
              </a>
            </div>
          ) : options?.checkoutAvailable ? (
            <form onSubmit={handleContribution} className="flex flex-col sm:flex-row sm:items-end gap-3">
              <label className="min-w-0 flex-1 text-sm text-slate-600 font-semibold">
                Contribution amount (₹)
                <input
                  type="text"
                  inputMode="decimal"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder={minimumText.replace('₹', '')}
                  maxLength={18}
                  required
                  className="mt-1.5 w-full bg-slate-800/60 border border-slate-700 rounded-xl px-3 py-3 text-white placeholder-slate-600 focus:outline-none focus:border-amber-500"
                />
              </label>
              <button
                type="submit"
                disabled={action !== null || activatingFree}
                className="bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white px-4 py-3 rounded-xl font-semibold transition flex items-center justify-center gap-2 disabled:opacity-60"
              >
                {action === 'checkout' ? (
                  <><Loader2 aria-hidden="true" className="animate-spin" size={16} /> Opening Razorpay…</>
                ) : (
                  <>Contribute with Razorpay <ArrowRight aria-hidden="true" size={16} /></>
                )}
              </button>
            </form>
          ) : options && (
            <>
              <a
                href={options.paymentUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 border border-slate-600 bg-slate-800 hover:bg-slate-700 text-white rounded-xl px-4 py-3 font-semibold transition"
              >
                Contribute on Razorpay <ExternalLink aria-hidden="true" size={17} />
              </a>
              <p className="text-slate-600 text-sm mt-2">Choose your amount on Razorpay. It opens in a new tab.</p>
            </>
          )}

          {(options?.checkoutAvailable || returningFromPayment || existingCheckout) && (
            <button
              type="button"
              onClick={() => runPaymentAction('status')}
              disabled={action !== null || activatingFree}
              className="mt-3 px-3 py-2 rounded-lg text-sm font-semibold text-slate-600 hover:text-slate-800 disabled:opacity-60"
            >
              Check contribution status
            </button>
          )}
        </section>
      </main>
    </div>
  );
}
