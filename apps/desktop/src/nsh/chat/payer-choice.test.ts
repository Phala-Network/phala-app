import { expect, test } from "nsh/test";
import type { Adding, Funding, Payer } from "./account-store";
import { payerName } from "./account-usage";
import { balanceBeside, choosePayer } from "./payer-choice";

const workspaces = [{ id: 1, name: "Default", isDefault: true }];
const place = (id: string) => ({ id, workspace: "Default" });
/** What is offered, or what is taken without a question. */
async function offered(hasPlan: boolean | undefined, before?: string, adding?: Adding) {
  let asked: string[] | undefined;
  const account = before ? { payers: [place(before)], paying: before } : undefined;
  const chosen = await choosePayer({ workspaces, hasPlan }, account, async (options) => { asked = options.map(({ id }) => id); return undefined; }, adding);
  return asked ?? chosen?.id;
}

test("the balance never takes the place of a plan without a question", async () => {
  // The provider did not tell whether there is a plan.
  expect(await offered(undefined)).toEqual(["1/subscription", "1/credits"]);
  // The plan that paid before has ended.
  expect(await offered(false, "1/subscription")).toEqual(["1/credits"]);
});

test("nothing is asked where the answer is known", async () => {
  expect(await offered(false)).toBe("1/credits");
  expect(await offered(undefined, "1/subscription")).toBe("1/subscription");
  expect(await offered(undefined, "1/credits")).toBe("1/credits");
  expect(await offered(true, "1/subscription", { funding: "credits" })).toBe("1/credits");
});

test("a used-up plan gives way to the balance of its workspace, and where that is not known the user chooses", () => {
  const payer = (id: string, funding: Funding): Payer => ({ id, workspace: "Research", funding });
  const plan = payer("research/subscription", "subscription"), balance = payer("research/credits", "credits");
  const nameless = payer("sign-in:1/credits", "credits"), another = payer("studio/credits", "credits");
  expect(balanceBeside(plan, [plan, another, balance, nameless])).toBe(balance);
  expect(balanceBeside(plan, [plan, another])).toBeUndefined();
  expect(balanceBeside(plan, [plan, another, nameless])).toBe("ask");
  const namelessPlan = payer("sign-in:2/subscription", "subscription");
  expect([balanceBeside(namelessPlan, [namelessPlan, balance]), balanceBeside(namelessPlan, [namelessPlan])]).toEqual(["ask", undefined]);
});

test("two ways to pay with the same name have names of their own, also when they came within a minute", () => {
  const payer = (since: number): Payer => ({ id: `sign-in:${since}/credits`, workspace: "Research", funding: "credits", since });
  const start = new Date(2027, 0, 1, 12, 30, 5).getTime();
  expect(payerName(payer(start))).not.toBe(payerName(payer(start + 2_000)));
  expect(payerName({ ...payer(start), since: undefined })).toBe("Research · Balance");
});
