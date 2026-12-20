import { describe, expect, it, vi } from 'vitest';
import { buildInlineImageToken } from '@/lib/visualAgentPromptUtils';
import { createVisualAgentHandoffPayload, parseVisualAgentHandoff, stageVisualReference, takeVisualReference } from '@/lib/visualAgentHandoff';

describe('visual agent 首页交接包', () => {
  it('data URL 不进入消息标记，但必须作为独立参考图到达画板', () => {
    const src = 'data:image/png;base64,AAAA';
    expect(buildInlineImageToken(src, '参考图.png')).toBe('');

    const payload = createVisualAgentHandoffPayload({
      prompt: '重新设计一版',
      size: '1024x1024',
      modelId: 'pool_future-model-2099',
      imageSize: { w: 320, h: 240 },
      inlineImage: { src, name: '参考图.png' },
      timestamp: 1,
    });
    const parsed = parseVisualAgentHandoff(JSON.stringify(payload));

    expect(payload.messageText).not.toContain(src);
    expect(parsed).toMatchObject({
      prompt: {
        text: '重新设计一版',
        size: '1024x1024',
        inlineImage: { src, name: '参考图.png' },
      },
      modelId: 'pool_future-model-2099',
      imageSize: { w: 320, h: 240 },
    });
  });

  it('继续读取旧交接包中的远程图片标记', () => {
    const token = buildInlineImageToken('https://example.test/ref.png', '旧参考图.png');
    const parsed = parseVisualAgentHandoff(JSON.stringify({
      messageText: `${token}(@size:1024x1024) 调整布局`,
      assetId: null,
      modelId: 'pool_image1',
    }));

    expect(parsed?.prompt).toMatchObject({
      text: '调整布局',
      size: '1024x1024',
      inlineImage: { src: 'https://example.test/ref.png', name: '旧参考图.png' },
    });
  });
});

describe('首页本地文件只在同一标签页的一次跳转中有效', () => {
  it('图片不占用交接包配额，绑定工作区并且只能取一次', () => {
    const file = new File([new Uint8Array(3 * 1024 * 1024)], 'phone.jpg', { type: 'image/jpeg' });
    const raw = JSON.stringify(createVisualAgentHandoffPayload({
      prompt: '按原图修改', size: '1024x768', hasLocalImage: true, imageSize: { w: 4032, h: 3024 },
    }));
    stageVisualReference('first', file);
    expect(raw.length).toBeLessThan(512);
    expect(parseVisualAgentHandoff(raw)).toMatchObject({
      hasLocalImage: true, prompt: { text: '按原图修改', size: '1024x768' }, imageSize: { w: 4032, h: 3024 },
    });
    expect(takeVisualReference('other')).toBeNull();
    expect(takeVisualReference('first')).toBe(file);
    expect(takeVisualReference('first')).toBeNull();
  });

  it('换项目释放旧文件，跳转中断自动过期，旧计时器不能清掉新文件', () => {
    vi.useFakeTimers();
    try {
      stageVisualReference('old', new File([], 'a.png'));
      vi.advanceTimersByTime(30_000);
      stageVisualReference('next', new File([], 'b.png'));
      expect(takeVisualReference('old')).toBeNull();
      vi.advanceTimersByTime(30_001);
      expect(takeVisualReference('next')?.name).toBe('b.png');
      stageVisualReference('stale', new File([], 'c.png'));
      vi.advanceTimersByTime(60_000);
      expect(takeVisualReference('stale')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
