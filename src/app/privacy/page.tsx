import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy policy · Godown",
  description: "What Godown and the Godown AI WhatsApp agent store, why, and how to have it deleted.",
};

/**
 * Public page (no login): Meta needs a privacy policy link before the
 * WhatsApp app can be published. Keep it true to what the code does.
 */
const UPDATED = "29 December 2026";
const CONTACT = "+1 431 446 2716";

export default function PrivacyPage() {
  return (
    <main className="mx-auto w-full max-w-2xl px-5 py-10 text-[15px] leading-relaxed">
      <h1 className="text-2xl font-semibold">Privacy policy</h1>
      <p className="mt-1 text-sm opacity-70">Godown · last updated {UPDATED}</p>

      <section className="mt-6 space-y-3">
        <p>
          Godown is an order book for textile traders. Each firm keeps its orders, dispatches, stock and bills in
          its own workspace. The <strong>Godown AI</strong> WhatsApp number ({CONTACT}) helps a firm turn its
          WhatsApp messages into draft entries that a person in the firm checks and approves.
        </p>
      </section>

      <h2 className="mt-8 text-lg font-semibold">What we store</h2>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Your name, phone number and role in the firm, so you can log in and so the agent knows who sent a message.</li>
        <li>The firm&apos;s business records: parties, items, orders, dispatches, stock, bills and an activity log.</li>
        <li>
          WhatsApp messages sent to the Godown AI number or in a firm&apos;s Godown group, including photos and voice
          notes, and the drafts made from them. We keep the original so a message is never lost and can be checked later.
        </li>
        <li>Basic technical logs (time, error codes) to keep the service running and secure.</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">How we use it</h2>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>To read orders and dispatches from messages and show them as drafts for approval.</li>
        <li>To reply in WhatsApp with a short confirmation or a pending balance when asked.</li>
        <li>Nothing is written to a firm&apos;s books until an authorised person in that firm approves it.</li>
        <li>We do not sell your data, show ads, or use it for marketing.</li>
      </ul>

      <h2 className="mt-8 text-lg font-semibold">Who processes it</h2>
      <p className="mt-2">Only the services needed to run Godown:</p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Meta (WhatsApp Business Platform), to receive and send WhatsApp messages and login codes.</li>
        <li>Anthropic (Claude) and Sarvam AI, to read message text, photos and voice notes. They process it to give us the result.</li>
        <li>Vercel (hosting, Mumbai region) and Supabase (database), to run the app and store the data.</li>
      </ul>
      <p className="mt-2">
        A firm&apos;s data is only visible to that firm&apos;s members. Messages from one firm&apos;s group are never shown to another firm.
      </p>

      <h2 id="delete" className="mt-8 text-lg font-semibold">Deleting your data</h2>
      <p className="mt-2">
        To have your data or your firm&apos;s data deleted, ask your firm&apos;s owner, or message the Godown AI number
        ({CONTACT}) on WhatsApp with &quot;delete my data&quot; and your name. We confirm and delete it within 30 days,
        except records the law requires a business to keep, such as issued bills.
      </p>

      <h2 className="mt-8 text-lg font-semibold">Contact</h2>
      <p className="mt-2">Questions about this policy: message {CONTACT} on WhatsApp.</p>

      <hr className="my-8 opacity-20" />

      <h2 className="text-lg font-semibold" lang="hi">गोपनीयता (संक्षेप में)</h2>
      <div lang="hi" className="mt-2 space-y-2">
        <p>
          Godown आपका नाम, फ़ोन नंबर, फ़र्म के ऑर्डर-माल-बिल, और Godown AI नंबर पर भेजे गए WhatsApp संदेश (फ़ोटो और
          वॉइस नोट भी) रखता है, ताकि उनसे एंट्री का ड्राफ़्ट बन सके।
        </p>
        <p>फ़र्म का कोई व्यक्ति मंज़ूर करे, तभी कुछ खाते में लिखा जाता है। हम आपका डेटा बेचते नहीं, न विज्ञापन दिखाते हैं।</p>
        <p>
          डेटा हटवाने के लिए फ़र्म के मालिक से कहें, या {CONTACT} पर WhatsApp करें: &quot;delete my data&quot; और अपना नाम।
          30 दिन में हटा दिया जाएगा (कानून से ज़रूरी बिल जैसे रिकॉर्ड छोड़कर)।
        </p>
      </div>
    </main>
  );
}
