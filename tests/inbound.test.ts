import { describe, expect, it, vi } from 'vitest'
import { inboundContent } from '../src/inbound.js'

const config = { mediaDownloadTimeoutMs: 1_000 } as never

describe('inboundContent', () => {
  it('labels group speakers and carries non-image attachment URLs', async () => {
    const ctx = {
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
        saveImage: vi.fn(),
      },
    } as never
    const blocks = await inboundContent(ctx, config, {
      kind: 'group',
      senderId: 'sender-openid',
      senderName: 'Alice',
      content: 'hello',
      attachments: [{ content_type: 'application/pdf', url: 'https://example.test/a.pdf', filename: 'a.pdf' }],
    } as never)
    expect(blocks).toEqual([{ type: 'text', text: [
      '[QQ group message from Alice]',
      'hello',
      '[QQ attachment: a.pdf; URL: https://example.test/a.pdf]',
    ].join('\n') }])
  })

  it('stores supported images as durable Harness attachments', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-length': '3' },
    })))
    const ref = { attachmentId: 'sha256:x', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
    const saveImage = vi.fn(async () => ref)
    const ctx = {
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
        saveImage,
      },
    } as never
    const blocks = await inboundContent(ctx, config, {
      kind: 'c2c', senderId: 'u', content: '',
      attachments: [{ content_type: 'image/png', url: 'https://example.test/a.png' }],
    } as never)
    expect(saveImage).toHaveBeenCalledWith({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' })
    expect(blocks.at(-1)).toEqual({ type: 'image', attachment: ref })
    vi.unstubAllGlobals()
  })

  it('keeps an image usable as text metadata for a text-only model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([4, 5, 6]), {
      headers: { 'content-length': '3' },
    })))
    const ref = { attachmentId: 'sha256:fallback', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
    const ctx = {
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
        saveImage: vi.fn(async () => ref),
      },
    } as never
    const blocks = await inboundContent(ctx, config, {
      kind: 'c2c', senderId: 'u', content: 'look',
      attachments: [{ content_type: 'image/jpeg', url: 'https://example.test/a.jpg', filename: 'a.jpg' }],
    } as never, false)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ type: 'text' })
    expect((blocks[0] as { text: string }).text).toContain('sha256:fallback')
    expect((blocks[0] as { text: string }).text).toContain('text-only')
    vi.unstubAllGlobals()
  })
})
