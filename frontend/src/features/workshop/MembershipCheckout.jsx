import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowRight, CreditCard, Loader2 } from 'lucide-react';
import { apiFetch } from '../../shared/api.js';

export default function MembershipCheckout({ returningFromPayment, refreshSession }) {
  const navigate = useNavigate();
  const [action, setAction] = useState(returningFromPayment ? 'status' : null);
  const [paymentStatus, setPaymentStatus] = useState(null);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const requestInProgress = useRef(false);
  const returnChecked = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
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
        setError(data.message || fallback);
        return;
      }

      if (data.active === true) {
        await refreshSession();
        if (mounted.current) navigate('/complete-profile', { replace: true });
        return;
      }

      if (checking) {
        setPaymentStatus(data.pending ? 'pending' : 'inactive');
        return;
      }

      const checkoutUrl = new URL(data.checkoutUrl);
      if (checkoutUrl.origin !== 'https://rzp.io' || checkoutUrl.username || checkoutUrl.password) {
        throw new Error('Unexpected checkout URL');
      }
      window.location.assign(checkoutUrl.href);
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
    <div className="min-h-[calc(100vh-5rem)] bg-slate-950 flex items-center justify-center p-4 py-12">
      <div className="account-panel w-full max-w-xl bg-slate-900 border border-amber-500/30 rounded-2xl p-6 sm:p-8 text-center shadow-2xl">
        <div className="inline-flex p-4 bg-amber-500/10 rounded-full text-amber-500 mb-4">
          <CreditCard aria-hidden="true" size={32} />
        </div>

        <h1 className="text-3xl font-bold text-white mb-2">Annual Workshop Membership</h1>
        <p className="text-slate-400 text-sm mb-6 max-w-md mx-auto">
          List your workshop in the dealer directory and receive customer quote requests.
        </p>

        <div className="bg-slate-950 border border-slate-800 rounded-xl p-5 mb-6">
          <p className="text-white text-xl font-bold">₹2,999 for one year</p>
          <p className="text-slate-400 text-sm mt-1">One-time payment with manual renewal.</p>
        </div>

        <div role="status" className="text-sm text-slate-400">
          {action === 'status' && <p className="mb-4">Checking your payment…</p>}
          {paymentStatus === 'pending' && (
            <p className="mb-4">Your payment is awaiting confirmation. If you already paid, check again in a moment.</p>
          )}
          {paymentStatus === 'inactive' && (
            <p className="mb-4">No payment has been confirmed for this membership.</p>
          )}
        </div>

        {error && (
          <div role="alert" className="mb-5 flex items-start gap-2 bg-red-500/10 border border-red-500/30 text-red-400 text-xs font-semibold px-4 py-3 rounded-xl text-left">
            <AlertCircle aria-hidden="true" size={16} className="shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <button
          type="button"
          onClick={() => runPaymentAction('checkout')}
          disabled={action !== null}
          className="w-full bg-amber-500 hover:bg-amber-400 text-slate-950 py-4 rounded-xl font-bold transition shadow-lg flex items-center justify-center gap-2 disabled:opacity-60"
        >
          {action === 'checkout' ? (
            <><Loader2 aria-hidden="true" className="animate-spin" size={20} /> Opening Razorpay…</>
          ) : (
            <>{paymentStatus === 'pending' ? 'Return to Razorpay' : 'Pay ₹2,999 with Razorpay'} <ArrowRight aria-hidden="true" size={18} /></>
          )}
        </button>

        <button
          type="button"
          onClick={() => runPaymentAction('status')}
          disabled={action !== null}
          className="mt-3 px-3 py-2 rounded-lg text-sm font-semibold text-slate-300 hover:text-amber-400 disabled:opacity-60"
        >
          Check payment status
        </button>
      </div>
    </div>
  );
}
