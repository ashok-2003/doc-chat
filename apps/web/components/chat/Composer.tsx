"use client";

import { LIMITS } from "@doc-chat/shared";
import { ArrowUp } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function Composer({ disabled, onSubmit }: { disabled: boolean; onSubmit: (question: string) => void }) {
  const [value, setValue] = useState("");
  const question = value.trim();

  function send() {
    if (!question || disabled) return;
    onSubmit(question);
    setValue("");
  }

  return (
    <form
      className="flex items-end gap-2 border-t bg-canvas p-3"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <textarea
        aria-label="Your question"
        value={value}
        maxLength={LIMITS.chat.maxQuestionChars}
        rows={1}
        placeholder="Ask about your documents"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        className="max-h-40 min-h-9 flex-1 resize-none rounded-md border border-input bg-canvas px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <Button type="submit" size="icon" disabled={disabled || !question} aria-label="Ask">
        <ArrowUp />
      </Button>
    </form>
  );
}
