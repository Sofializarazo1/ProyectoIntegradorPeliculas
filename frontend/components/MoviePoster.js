"use client";

import Image from "next/image";
import { useState } from "react";

export default function MoviePoster({ src, title, className = "", sizes = "(max-width: 768px) 48vw, 22vw", priority = false, decorative = false }) {
  const [failed, setFailed] = useState(false);
  const imageAvailable = typeof src === "string" && src.startsWith("http") && !failed;

  return (
    <div className={`movie-poster ${className}`} aria-label={decorative ? undefined : `Póster de ${title}`}>
      <div className="movie-poster__placeholder" aria-hidden="true">
        <span>{title}</span>
      </div>
      {imageAvailable && (
        <Image
          src={src}
          alt={decorative ? "" : `Póster de ${title}`}
          fill
          sizes={sizes}
          unoptimized
          {...(priority ? { priority: true } : { loading: "lazy" })}
          onError={() => setFailed(true)}
          className="movie-poster__image"
        />
      )}
      <span className="movie-poster__veil" aria-hidden="true" />
    </div>
  );
}
