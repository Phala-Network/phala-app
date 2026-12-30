// Which requests go out again, and that every answer is read to its end.
import { expect, test } from "nsh/test";
import { ChatError } from "../engine/types";
import { type SealedReply, type ServicePlatform, Unanswered } from "./channel";
import { createService } from "./service";

const instance = "https://chat.example";

/** A service whose channel gives these answers in turn. */
function answering(...answers: (SealedReply | ChatError)[]) {
  const sent: string[] = [];
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ method, path }) {
        sent.push(`${method} ${path}`);
        const answer = answers.shift()!;
        if (answer instanceof ChatError) throw answer;
        return answer;
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  return { sent, service: createService(platform, instance) };
}

/** Tells whether somebody read to its end. */
function empty() {
  let ended = false;
  const body = new ReadableStream<Uint8Array>({ pull(controller) { ended = true; controller.close(); } }, { highWaterMark: 0 });
  return { answer: { status: 204, body }, ended: () => ended };
}

test("a request without an answer goes out once more, a write too", async () => {
  const { answer, ended } = empty();
  const { sent, service } = answering(new Unanswered(), answer);
  await service.send({ method: "PUT", path: "/one", body: {}, instance });
  expect(sent).toEqual(["PUT /one", "PUT /one"]);
  expect(ended()).toBe(true);
});

test("it goes out no third time, and not again when that would cost twice, an answer began or the caller left", async () => {
  const silent = answering(new Unanswered(), new Unanswered());
  await expect(silent.service.send({ method: "PUT", path: "/one", instance })).rejects.toThrow("could not be reached");
  expect(silent.sent.length).toBe(2);

  const costly = answering(new Unanswered());
  await expect(costly.service.send({ method: "POST", path: "/one", once: true, instance })).rejects.toThrow("could not be reached");
  expect(costly.sent.length).toBe(1);

  const cut = answering(new ChatError("interrupted", "cut"));
  await expect(cut.service.send({ method: "PUT", path: "/one", instance })).rejects.toThrow("cut");
  expect(cut.sent.length).toBe(1);

  const left = answering(new Unanswered());
  await expect(left.service.send({ method: "GET", path: "/one", instance, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(left.sent.length).toBe(1);
});
