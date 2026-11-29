import { InferenceClient, type InferenceProviderOrPolicy } from '@huggingface/inference';
import { IPlugin, BotTool, ExecutionContext, ToolResult } from '../types.js';
import { config } from '../../config/env.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_REQUEST_TIMEOUT_MS = 120_000;

type ImageInferenceClient = Pick<InferenceClient, 'textToImage'>;
type ImageInferenceClientFactory = (token: string) => ImageInferenceClient;

function detectImageMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) {
    return 'image/gif';
  }
  return undefined;
}

function canRetryWithAutomaticProvider(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const details = error as {
    name?: string;
    message?: string;
    httpResponse?: { status?: number };
    status?: number;
    statusCode?: number;
  };
  if (details.name === 'AbortError' || details.name === 'TimeoutError') return false;

  const status = details.httpResponse?.status ?? details.status ?? details.statusCode;
  if ([400, 404, 422, 429, 500, 502, 503, 504].includes(Number(status))) return true;
  return /provider.{0,40}(?:unavailable|unsupported|not available|not support)|(?:unsupported|not available).{0,40}provider/i.test(
    details.message || ''
  );
}

/** Call the supported Hugging Face text-to-image API and validate its binary output. */
export async function requestGeneratedImage(
  client: ImageInferenceClient,
  prompt: string,
  options: { model?: string; provider?: string; signal?: AbortSignal } = {}
): Promise<Buffer> {
  const model = (options.model || config.huggingface.model).trim();
  const provider = (options.provider || config.huggingface.provider).trim() || 'auto';
  if (!model) throw new Error('No Hugging Face image model is configured.');

  const image = await client.textToImage(
    {
      model,
      provider: provider as InferenceProviderOrPolicy,
      inputs: prompt,
    },
    {
      signal: options.signal || AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS),
      // The SDK otherwise retries every 503 recursively with no retry limit, which can
      // pin the request until its timeout and prevent our provider fallback from running.
      retry_on_error: false,
    }
  );

  const imageBlob = image as Blob | undefined;
  if (
    !imageBlob ||
    typeof imageBlob.arrayBuffer !== 'function' ||
    !Number.isFinite(imageBlob.size)
  ) {
    throw new Error('The image provider returned an invalid image response.');
  }
  if (imageBlob.size <= 0) throw new Error('The image provider returned an empty image.');
  if (imageBlob.size > MAX_IMAGE_BYTES) throw new Error('The generated image exceeds the 20 MB send limit.');

  const buffer = Buffer.from(await imageBlob.arrayBuffer());
  const detectedMime = detectImageMime(buffer);
  const declaredMime = (imageBlob.type || '').toLowerCase().split(';', 1)[0];
  if (!detectedMime || (declaredMime.startsWith('image/') && declaredMime !== detectedMime)) {
    throw new Error('The image provider returned unsupported or invalid image data.');
  }
  return buffer;
}

export class ImageGenPlugin implements IPlugin {
  name = 'ImageGenerator';
  version = '3.0.0';
  description = 'Generates images from text prompts using the configured Hugging Face Inference Provider and model.';

  constructor(
    private readonly createInferenceClient: ImageInferenceClientFactory = (token) => new InferenceClient(token)
  ) {}

  tools: BotTool[] = [
    {
      name: 'generate_image',
      description:
        'Generates an image from the requested visual description using the configured Hugging Face model, then sends it in WhatsApp. Automatic provider routing is the default; provider availability failures may retry through automatic routing. Use for requests to draw, generate, create, show, or make a picture or image.',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'Describe the image to generate. The requested style and details are preserved.',
          },
          caption: {
            type: 'string',
            description: 'Optional caption to include with the generated image.',
          },
        },
        required: ['prompt'],
      },
      execute: async (
        args: { prompt: string; caption?: string },
        ctx: ExecutionContext
      ): Promise<ToolResult> => {
        const rawPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!rawPrompt) {
          return { success: false, message: 'Please provide a prompt describing the image you want to generate.' };
        }
        if (rawPrompt.length > 2_000) {
          return { success: false, message: 'Please keep the image prompt under 2,000 characters.' };
        }

        const hfToken = config.huggingface.apiKey.trim();
        if (!hfToken) {
          return {
            success: false,
            message: 'Image generation is not configured. Set HF_TOKEN or HUGGINGFACE_API_KEY in the deployment environment.',
          };
        }

        const model = config.huggingface.model.trim();
        const provider = config.huggingface.provider.trim() || 'auto';
        try {
          console.log(`[ImageGen] Generating ${model} image via ${provider} for: "${rawPrompt.slice(0, 80)}..."`);
          const client = this.createInferenceClient(hfToken);
          let imageBuffer: Buffer;
          try {
            imageBuffer = await requestGeneratedImage(client, rawPrompt, { model, provider });
          } catch (providerError) {
            if (provider === 'auto' || !canRetryWithAutomaticProvider(providerError)) throw providerError;
            console.warn(`[ImageGen] Configured provider ${provider} failed; retrying with automatic provider routing.`);
            imageBuffer = await requestGeneratedImage(client, rawPrompt, { model, provider: 'auto' });
          }
          const sendResult = await ctx.sendImage(imageBuffer, args.caption?.trim() || `🎨 ${rawPrompt}`);
          if (!sendResult?.key?.id) {
            return {
              success: false,
              message: 'The image was generated, but WhatsApp did not confirm that it was sent.',
              data: { prompt: rawPrompt, model, provider, sizeBytes: imageBuffer.length },
            };
          }

          return {
            success: true,
            message: 'Image generated and sent to WhatsApp.',
            data: { prompt: rawPrompt, model, provider, sizeBytes: imageBuffer.length },
          };
        } catch (err: unknown) {
          const detail = err instanceof Error ? err.message : String(err || 'Unknown image generation error');
          console.warn(`[ImageGen] Image generation failed (${model} via ${provider}): ${detail.slice(0, 240)}`);
          return {
            success: false,
            message: 'Could not generate the image right now. Check the configured Hugging Face model, provider access, and inference quota, then try again.',
          };
        }
      },
    },
  ];
}

export const imageGenPlugin = new ImageGenPlugin();
