import { Router } from "express";

export const meRouter = Router().get("/me", (req, res) => {
  res.json({ userId: req.userId });
});
