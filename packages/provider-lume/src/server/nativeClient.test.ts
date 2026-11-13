import { Client, portConnection } from "@repo/client";
import { createTestPort, FakeApp } from "@repo/client/testing";
import { expect, it } from "vite-plus/test";

it("negotiates and sends over the vendored native client's in-memory connection on Node", async () => {
  const app = new FakeApp();
  app.createSession("native-client-test");
  const client = await Client.connect(portConnection(createTestPort(app)), {});
  try {
    const attachment = await client.attach("native-client-test");
    await attachment.send({ message: { role: "user", content: "hello from T3" } });
    expect(app.sentMessages).toEqual([{ role: "user", content: "hello from T3" }]);
  } finally {
    await client.close();
  }
});
