import { useState, type ReactNode } from "react";

export function AvatarImage({ src, fallback }: { src?: string | null; fallback: ReactNode }) {
    const [failedSrc, setFailedSrc] = useState<string | null>(null);
    if (!src || src === failedSrc) return <>{fallback}</>;
    return <img src={src} alt="" className="w-full h-full rounded-[inherit] object-cover" onError={() => setFailedSrc(src)} />;
}
