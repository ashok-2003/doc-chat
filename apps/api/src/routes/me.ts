import { Router } from "express";

export const meRouter = Router().get("/", (req, res) => {
  res.json({ userId: req.userId });
});
