import { describe, expect, it, vi } from 'vitest';

const sent: any[] = [];
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: class { send = async (cmd: any, opts: any) => { sent.push({ input: cmd.input, opts }); return { output: { message: { content: [{ text: ' Slow to 25 now. ' }] } } }; } },
  ConverseCommand: class { constructor(public input: any) {} },
}));
vi.mock('@aws-sdk/client-polly', () => ({
  PollyClient: class { send = async (cmd: any) => { sent.push({ input: cmd.input }); return { AudioStream: { transformToByteArray: async () => new Uint8Array([9]) } }; } },
  SynthesizeSpeechCommand: class { constructor(public input: any) {} },
}));

const { createBedrockLlm, DEFAULT_MODEL_ID } = await import('../src/describe.js');
const { createPollyTts } = await import('../src/speak.js');

describe('AWS client adapters (SDK mocked)', () => {
  it('calls Bedrock Converse with the Nova 2 Lite inference profile and an abort signal', async () => {
    sent.length = 0;
    const llm = createBedrockLlm({ region: 'us-east-1' });
    expect(llm.modelId).toBe('us.amazon.nova-2-lite-v1:0');
    expect(DEFAULT_MODEL_ID).toBe(llm.modelId);
    const ctrl = new AbortController();
    expect(await llm.complete({ system: 'S', user: 'U', signal: ctrl.signal })).toBe('Slow to 25 now.');
    expect(sent[0].input).toMatchObject({ modelId: 'us.amazon.nova-2-lite-v1:0', system: [{ text: 'S' }], messages: [{ role: 'user', content: [{ text: 'U' }] }] });
    expect(sent[0].opts.abortSignal).toBe(ctrl.signal);
    expect(createBedrockLlm({ region: 'us-east-1', modelId: 'global.amazon.nova-2-lite-v1:0' }).modelId).toBe('global.amazon.nova-2-lite-v1:0');
  });

  it('calls Polly with neural Kajal in hi-IN / en-IN', async () => {
    sent.length = 0;
    const tts = createPollyTts({ region: 'us-east-1' });
    expect([...(await tts.synthesize({ text: 'रफ़्तार 25 करें।', lang: 'hi' }))]).toEqual([9]);
    await tts.synthesize({ text: 'Slow to 25.', lang: 'en' });
    expect(sent.map((s) => s.input)).toMatchObject([
      { VoiceId: 'Kajal', LanguageCode: 'hi-IN', Engine: 'neural', OutputFormat: 'mp3', Text: 'रफ़्तार 25 करें।' },
      { VoiceId: 'Kajal', LanguageCode: 'en-IN', Engine: 'neural', OutputFormat: 'mp3' },
    ]);
  });
});
