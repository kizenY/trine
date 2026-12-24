/**
 * 图片灯箱：点击气泡里的图片（markdown 图片或附件图片）后全屏查看、再点切换放大、Esc/点遮罩关闭。
 *
 * 只渲染调用方给的 src（markdown 已由 urlTransform 限制为 data:/同源相对路径，附件是本地 blob/明文 URL），
 * 灯箱自己不发任何网络请求。Portal 挂到 body，避免被气泡的 overflow/transform 裁掉；挂载期间锁定页面滚动。
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { XIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import { cn } from '@/lib/utils.ts';

export interface LightboxImage {
  src: string;
  alt: string;
}

export type OpenLightbox = (image: LightboxImage) => void;

export const ImageLightboxContext = createContext<OpenLightbox | null>(null);

export function useImageLightbox(): OpenLightbox | null {
  return useContext(ImageLightboxContext);
}

/** 放大后再点一次回到适应屏幕；大图按 1.75 倍原尺寸放大，滚动查看 */
const ZOOM_FACTOR = 1.75;

export function ImageLightbox({ image, onClose }: { image: LightboxImage; onClose: () => void }): React.JSX.Element {
  const [zoomed, setZoomed] = useState(false);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const imgStyle = zoomed && natural !== null ? { width: `${Math.round(natural.w * ZOOM_FACTOR)}px`, maxWidth: 'none', maxHeight: 'none' } : undefined;

  return createPortal(
    <div
      data-testid="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt === '' ? '图片预览' : `图片预览：${image.alt}`}
      className="fixed inset-0 z-[100] flex flex-col bg-black/85 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-white/90">
        <span data-testid="image-lightbox-alt" className="min-w-0 flex-1 truncate text-[12.5px]">
          {image.alt === '' ? '图片预览' : image.alt}
        </span>
        <button
          type="button"
          data-testid="image-lightbox-zoom"
          aria-label={zoomed ? '适应屏幕' : '放大'}
          title={zoomed ? '适应屏幕' : '放大'}
          className="flex size-10 items-center justify-center rounded-lg hover:bg-white/15"
          onClick={(e) => {
            e.stopPropagation();
            setZoomed((z) => !z);
          }}
        >
          {zoomed ? <ZoomOutIcon className="size-4" /> : <ZoomInIcon className="size-4" />}
        </button>
        <button
          ref={closeRef}
          type="button"
          data-testid="image-lightbox-close"
          aria-label="关闭"
          title="关闭 (Esc)"
          className="flex size-10 items-center justify-center rounded-lg hover:bg-white/15"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <img
          data-testid="image-lightbox-img"
          src={image.src}
          alt={image.alt}
          draggable={false}
          style={imgStyle}
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth > 0 && el.naturalHeight > 0) setNatural({ w: el.naturalWidth, h: el.naturalHeight });
          }}
          onClick={(e) => {
            e.stopPropagation();
            setZoomed((z) => !z);
          }}
          className={cn(
            'rounded-lg shadow-2xl transition-[width] duration-150 select-none',
            zoomed ? 'max-h-none max-w-none cursor-zoom-out' : 'max-h-[calc(100vh-5rem)] max-w-full cursor-zoom-in object-contain',
          )}
        />
      </div>
    </div>,
    document.body,
  );
}

/**
 * 管理一个灯箱状态；返回打开函数与要挂到树里的节点。
 * 用 useCallback 保证 onClose 引用稳定（灯箱 effect 依赖它）。
 */
export function useLightbox(): {
  open: OpenLightbox;
  lightbox: React.JSX.Element | null;
} {
  const [image, setImage] = useState<LightboxImage | null>(null);
  const open = useCallback<OpenLightbox>((next) => setImage(next), []);
  const close = useCallback(() => setImage(null), []);
  const lightbox = image === null ? null : <ImageLightbox image={image} onClose={close} />;
  return { open, lightbox };
}
