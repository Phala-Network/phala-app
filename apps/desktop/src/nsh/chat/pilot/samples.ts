// Recorded replies for the mock transport. Nothing here came from a real account.

const tableAndCode = `## Where each part of a message is readable

| Place | Sees the text? | Why |
| --- | :---: | --- |
| Your device | Yes | It encrypts the message |
| The network | No | It carries ciphertext |
| The secure hardware | Yes | It holds the key and runs the model service |

The device checks a **fresh nonce** before it encrypts anything:

\`\`\`ts
const nonce = crypto.getRandomValues(new Uint8Array(32));
const report = await attest(nonce);
if (!report.verified) throw new Error("Nothing was sent");
\`\`\`

1. Ask for a report bound to the nonce.
2. Check the hardware signature.
3. Encrypt to the key *inside* that report.

> A failed check stops here. There is no unencrypted fallback.
`;

const chinese = `## 端到端加密是怎么工作的？

消息在**你的设备上**就已经加密，只有经过验证的安全硬件才能打开它。

- 设备先发送一个随机数，要求硬件证明自己的身份；
- 验证通过后，才用报告里的公钥加密消息；
- 验证失败时，**不会发送任何内容**。

混排测试：在 iPhone 17 上输入“你好，world！”时，标点（包括「引号」和——破折号）应该正确换行，不会出现在行首。

| 步骤 | 说明 | 耗时 |
| --- | --- | ---: |
| 验证 | 检查硬件签名 | 约 1 秒 |
| 加密 | 在设备上完成 | 不到 1 毫秒 |
`;

const math = `The quadratic formula solves $ax^2 + bx + c = 0$:

$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$

The **discriminant** $\\Delta = b^2 - 4ac$ tells how many real roots there are:

- $\\Delta > 0$: two roots
- $\\Delta = 0$: one root
- $\\Delta < 0$: none

As a sum, Euler's number is

$$e = \\sum_{n=0}^{\\infty} \\frac{1}{n!} \\approx 2.71828$$
`;

const section = (n: number) => `### ${n}. A section of the long reply

This paragraph is here to show how a long reply reads while it arrives. The newest line stays in view, and scrolling up stops the page from moving under you. Inline \`code\`, **strong text** and [a link](https://phala.com) keep their look while the text around them is still incomplete.

- First point of section ${n}
- Second point, with *emphasis*

`;

const imageLink = `Here is the diagram I would draw:

![Request path](https://example.com/diagram.png)

The picture above is on another website, so it was not loaded.
`;

export interface Sample {
  prompt: string;
  reasoning?: string;
  text: string;
  /** How the reply ends instead of finishing. */
  failure?: "quota" | "interrupted" | "reply";
}

export const samples: readonly Sample[] = [
  {
    prompt: "Who can read my messages? Show a table and code.",
    reasoning: "The user wants to know who can read the text. I should list each place it passes through, then show the check in code and say what happens when it fails.",
    text: tableAndCode,
  },
  { prompt: "用中文解释端到端加密", reasoning: "用户希望用中文得到解释。先说结论，再列出步骤，最后给出一个简单的表格。", text: chinese },
  { prompt: "Explain the quadratic formula", text: math },
  { prompt: "Write a long reply", text: Array.from({ length: 24 }, (_, at) => section(at + 1)).join("") },
  { prompt: "Show a picture from the web", text: imageLink },
  { prompt: "Sample: credit used up", text: "", failure: "quota" },
  { prompt: "Sample: connection lost", text: tableAndCode.slice(0, 420), failure: "interrupted" },
  { prompt: "Sample: reply not verified", text: "This reply arrived, but its proof did not pass.", failure: "reply" },
];

const fallback: Sample = {
  prompt: "",
  text: "This is a recorded sample reply. No model read your message, and nothing left this device.\n\nTry one of the suggestions in a new chat to see tables, code, math, Chinese text and errors.",
};

const imageReply: Sample = {
  prompt: "",
  text: "I received your image. This is a recorded sample reply, so nobody looked at it and it did not leave this device.",
};

export function sampleFor(text: string, hasImage: boolean): Sample {
  return samples.find(({ prompt }) => prompt === text) ?? (hasImage ? imageReply : fallback);
}
