import express, { Request, Response } from "express";
import request from "supertest";
import { z } from "zod";
import {
  validateRequest,
  validateQuery,
  validateParams,
  parseBody,
} from "../validation";

function buildApp() {
  const app = express();
  app.use(express.json());

  const BodySchema = z.object({
    name: z.string().min(1),
    amount: z.number().positive(),
    meta: z.object({ tag: z.string() }).optional(),
  });

  app.post("/body", validateRequest(BodySchema), (req: Request, res: Response) => {
    res.json({ body: req.body });
  });

  app.post(
    "/optional",
    validateRequest(z.object({ note: z.string().optional() })),
    (req: Request, res: Response) => {
      res.json({ body: req.body });
    },
  );

  app.get(
    "/query",
    validateQuery(z.object({ limit: z.coerce.number().int().max(100).default(10) })),
    (req: Request, res: Response) => {
      res.json({ query: req.query });
    },
  );

  app.get(
    "/params/:id",
    validateParams(z.object({ id: z.string().uuid() })),
    (req: Request, res: Response) => {
      res.json({ params: req.params });
    },
  );

  app.post("/inline", (req: Request, res: Response) => {
    const body = parseBody(z.object({ confirmed: z.literal(true) }), req, res);
    if (!body) return;
    res.json({ ok: body.confirmed });
  });

  return app;
}

describe("validation middleware", () => {
  const app = buildApp();

  it("passes a valid body through", async () => {
    const res = await request(app).post("/body").send({ name: "a", amount: 5 });
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ name: "a", amount: 5 });
  });

  it("replaces req.body with parsed output, stripping unknown keys", async () => {
    const res = await request(app)
      .post("/body")
      .send({ name: "a", amount: 5, isAdmin: true, status: "active" });
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ name: "a", amount: 5 });
  });

  it("strips unknown keys inside nested objects", async () => {
    const res = await request(app)
      .post("/body")
      .send({ name: "a", amount: 5, meta: { tag: "x", $where: "1==1" } });
    expect(res.status).toBe(200);
    expect(res.body.body.meta).toEqual({ tag: "x" });
  });

  it("rejects wrong field types with 400 and issue details", async () => {
    const res = await request(app).post("/body").send({ name: "a", amount: "5" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Validation error");
    expect(res.body.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "amount" })]),
    );
  });

  it("rejects unexpected nesting where a scalar is expected", async () => {
    const res = await request(app)
      .post("/body")
      .send({ name: { $ne: null }, amount: 5 });
    expect(res.status).toBe(400);
    expect(res.body.details[0].path).toBe("name");
  });

  it("rejects non-object bodies (arrays)", async () => {
    const res = await request(app).post("/body").send([{ name: "a", amount: 5 }]);
    expect(res.status).toBe(400);
  });

  it("treats a missing body as {} so optional-only schemas pass", async () => {
    const res = await request(app).post("/optional");
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({});
  });

  it("replaces req.query with coerced values and defaults", async () => {
    const ok = await request(app).get("/query?limit=25&extra=1");
    expect(ok.status).toBe(200);
    expect(ok.body.query).toEqual({ limit: 25 });

    const dflt = await request(app).get("/query");
    expect(dflt.body.query).toEqual({ limit: 10 });

    const bad = await request(app).get("/query?limit=1000");
    expect(bad.status).toBe(400);
  });

  it("validates route params", async () => {
    const bad = await request(app).get("/params/not-a-uuid");
    expect(bad.status).toBe(400);

    const id = "4f8c2a7e-9b1d-4c3e-8a2f-1d2e3f4a5b6c";
    const ok = await request(app).get(`/params/${id}`);
    expect(ok.status).toBe(200);
    expect(ok.body.params).toEqual({ id });
  });

  it("parseBody returns typed data or sends a 400", async () => {
    const ok = await request(app).post("/inline").send({ confirmed: true });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);

    // A truthy-but-wrong value must not be accepted.
    const bad = await request(app).post("/inline").send({ confirmed: "false" });
    expect(bad.status).toBe(400);
  });
});
