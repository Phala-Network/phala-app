import { expect, test } from "nsh/test";
import type { Adding } from "./account-store";
import { choosePayer } from "./payer-choice";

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
