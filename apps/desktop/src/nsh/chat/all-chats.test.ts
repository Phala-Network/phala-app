import { expect, open, test } from "nsh/test";

test("trying again asks again, as the offer stays and there may be new chats by then", async () => {
  for (const [button, answer] of [["All chats", "Move to the bin"], ["All chats", "Delete for good now"], ["The bin", "Empty the bin"]]) {
    const app = await open("./demo/AllChats.tsx", { platform: "windows", width: 800, height: 600 });
    const press = (label: string) => app.press(`role:button[${label}]`);
    await app.waitFor("text:Chats: Old");
    await press(button!);
    await app.waitFor(`role:button[${answer}]`);
    await press(answer!);
    await app.waitFor("text:/^Not everything could be /");
    await press("Write");
    await press("Try again");
    await app.waitFor(`role:button[${answer}]`);
    await app.waitFor("text:Chats: New");
    await press("Cancel");
    await app.waitFor("text:Chats: New");
    await press(button!);
    await app.waitFor(`role:button[${answer}]`);
    await press(answer!);
    await app.waitFor("text:Chats: none");
  }
}, 60_000);
