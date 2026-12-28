export const metadata = {
  title: "Contact support | egghead",
  robots: { index: false, follow: false },
};

export default function CheckoutSupportPage() {
  return (
    <main className="mx-auto max-w-xl px-6 py-20">
      <h1 className="text-3xl font-semibold">Contact support</h1>
      <p className="mt-4">We couldn’t start your checkout. Please contact us so we can help.</p>
      <a className="mt-6 inline-block underline" href="mailto:support@egghead.io">
        support@egghead.io
      </a>
    </main>
  );
}
