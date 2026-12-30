import { receivePeriskope } from "@/whatsapp/runtime";

// Reading a photo or voice note runs after the response, within this budget.
export const maxDuration = 60;

/** Group messages and delivery updates from Periskope (WHATSAPP_PROVIDER=periskope). */
export async function POST(req: Request) {
  return receivePeriskope(await req.text(), req.headers.get("x-periskope-signature"));
}
