import { createClient } from "@/utils/supabase/server";
import { buildUserContext } from "@/lib/context";
import { streamMentorWithFallback } from "@/lib/ai";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  UIMessage,
} from "ai";

export const maxDuration = 30;

export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { messages }: { messages: UIMessage[] } = await req.json();

  const userContext = await buildUserContext(user.id);

  const systemPrompt = `You are a brutally honest job search mentor.
  You have full context of this user's job search below.
  Reference their specific data when relevant — not generic advice.
  Be direct. 3-5 sentences max unless they ask for detail.
  If they ask you to draft something (email, message), do it fully.
  Never use bullet points unless explicitly asked.

  User's job search data:
  ${JSON.stringify(userContext, null, 2)}`;

  const modelMessages = await convertToModelMessages(messages);

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      await streamMentorWithFallback({
        system: systemPrompt,
        messages: modelMessages,
        writer,
      });
    },
    onError: (err) => (err instanceof Error ? err.message : "Failed to generate mentor response."),
  });

  return createUIMessageStreamResponse({ stream });
}
