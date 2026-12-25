// What the routes for a signed-in person accept, written down for the dashboard's tests: their fake
// server checks every request against this file, so a page that sends what the server refuses fails
// there. After a change to a schema: npx vitest run tests/person-request-schema.test.ts -u
import { expect, it } from "vitest";
import { z } from "zod";
import { ChangeSchema } from "../src/person-change.js";
import { ReadSchema, RightsSchema } from "../src/person-routes.js";

it("the dashboard's copy of the request schemas is the server's", async () => {
  const schemas = Object.fromEntries(Object.entries({ "/person/read": ReadSchema, "/person/rights": RightsSchema, "/memory/change": ChangeSchema })
    .map(([path, schema]) => [path, z.toJSONSchema(schema, { io: "input" })]));
  await expect(`${JSON.stringify(schemas, null, 1)}\n`).toMatchFileSnapshot("../../dashboard/tests/person_requests.schema.json");
});
