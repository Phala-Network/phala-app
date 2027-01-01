import { expect, open, test } from "nsh/test";

for (const [demo, there] of [["Bare", true], ["NoComputer", false]] as const) {
  test(`a computer is ${there ? "" : "not "}spoken of where the service has ${there ? "them" : "none"}`, async () => {
    const app = await open(`./demo/${demo}.tsx`, { platform: "windows", width: 1280, height: 800 });
    await app.waitFor("label:/^Account: /", { timeout: 20_000 });
    expect(app.count("role:button[Budget in Excel]")).toBe(there ? 1 : 0);
    await app.press("label:/^Account: /");
    await app.waitFor("text:Settings");
    await app.press("text:Settings");
    await app.press("role:tab[Data]");
    await app.waitFor("label:Import chats");
    expect(app.count("text:Files on the computer")).toBe(there ? 1 : 0);
    expect(app.count("role:switch[Let Chat use the computer]")).toBe(there ? 1 : 0);
  }, 60_000);
}
