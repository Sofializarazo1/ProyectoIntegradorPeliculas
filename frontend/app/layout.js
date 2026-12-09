import "./globals.css";
import Image from "next/image";
import { Bebas_Neue, Manrope } from "next/font/google";
import ChatAssistant from "../components/ChatAssistant";

const manrope = Manrope({
  subsets: ["latin"],
  variable: "--font-manrope",
  display: "swap"
});

const bebasNeue = Bebas_Neue({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-bebas",
  display: "swap"
});

export const metadata = {
  title: "FLIX26 — DCIC · Cine & Catálogo",
  description: "Descubre películas, explora historias y comparte tus reseñas en DCIC-Flix26.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
    apple: "/icon.svg"
  }
};

export default function RootLayout({ children }) {
  return (
    <html lang="es" className={`${manrope.variable} ${bebasNeue.variable}`}>
      <body>
        <header className="site-header">
          <a className="brand" href="/" aria-label="FLIX26, inicio">
            <Image className="brand__logo" src="/logo.svg" alt="FLIX26 · DCIC Cine & Catálogo" width={188} height={48} priority />
          </a>
          <nav className="site-nav" aria-label="Navegación principal">
            <a href="/#catalog">CATÁLOGO</a>
            <a href="/#genres">GÉNEROS</a>
            <a href="/#recommendations">RECOMENDADAS</a>
          </nav>
          <div className="header-note"><span className="live-dot" /> DCIC · CINE &amp; CATÁLOGO</div>
          <details className="mobile-menu">
            <summary aria-label="Abrir menú de navegación"><span /><span /></summary>
            <nav aria-label="Navegación móvil">
              <a href="/#catalog">CATÁLOGO</a>
              <a href="/#genres">GÉNEROS</a>
              <a href="/#recommendations">RECOMENDADAS</a>
            </nav>
          </details>
        </header>
        {children}
        <ChatAssistant />
        <footer className="site-footer">
          <a className="footer-brand" href="/" aria-label="Volver al inicio">
            <Image src="/logo.svg" alt="FLIX26" width={158} height={40} />
          </a>
          <div className="footer-column">
            <span>EXPLORAR</span>
            <a href="/#catalog">Catálogo</a>
            <a href="/#genres">Géneros</a>
          </div>
          <div className="footer-column">
            <span>DESCUBRIR</span>
            <a href="/#recommendations">Recomendadas</a>
            <a href="/#system">Estado del sistema</a>
          </div>
          <p>Un catálogo para volver a mirar.<br /><span>UNS · 2026</span></p>
        </footer>
      </body>
    </html>
  );
}
