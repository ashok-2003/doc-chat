"use client";

import { Toaster as Sonner, type ToasterProps } from "sonner";

export function Toaster(props: ToasterProps) {
  return (
    <Sonner
      theme="light"
      toastOptions={{ classNames: { toast: "!border-hairline !bg-canvas !text-ink !shadow-overlay" } }}
      {...props}
    />
  );
}
