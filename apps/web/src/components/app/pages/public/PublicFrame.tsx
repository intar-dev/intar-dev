import { useRef, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import { BrandMark } from "../../patterns/BrandMark";
import { useSessionAccess } from "../../hooks/useSession";
import { ThemeToggle } from "../../theme";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const LINKS = [
  { to: "/catalog", label: "Courses" },
  { to: "/desktop", label: "Desktop app" },
] as const;

const footerLinkClassName =
  "inline-flex items-center justify-center text-muted-foreground underline decoration-border underline-offset-4 transition-colors duration-150 hover:text-foreground hover:decoration-border-strong pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/**
 * The header every public page shares. The links fold into a menu on phones.
 * `home` is the landing page, whose hero holds the sign-in actions itself.
 */
export function PublicHeader({
  className,
  home = false,
}: {
  className?: string;
  home?: boolean;
}) {
  const { access, isLoading } = useSessionAccess();
  const menu = useRef<HTMLDetailsElement>(null);
  const closeMenu = () => menu.current?.removeAttribute("open");
  return (
    <header
      className={cn(
        "mx-auto flex min-h-14 w-full max-w-7xl shrink-0 items-center justify-between gap-4 px-[var(--page-inset)] sm:min-h-[4.75rem]",
        className,
      )}
    >
      <BrandMark />
      <div className="flex items-center gap-1 sm:gap-2">
        <nav aria-label="Site" className="hidden items-center gap-1 md:flex">
          {LINKS.map((link) => (
            <Link
              key={link.to}
              to={link.to}
              className={buttonVariants({
                variant: "ghost",
                className:
                  "text-muted-foreground hover:text-foreground aria-[current=page]:text-foreground",
              })}
            >
              {link.label}
            </Link>
          ))}
        </nav>
        <ThemeToggle />
        {home || isLoading ? null : access === "active" ? (
          <Link to="/courses" className={buttonVariants({ variant: "outline" })}>
            Your courses
          </Link>
        ) : (
          // The landing page holds both ways to sign in.
          <Link to="/" className={buttonVariants({ variant: "outline" })}>
            Sign in
          </Link>
        )}
        {/* A native disclosure: it closes on Escape, when focus leaves it, and
            when a link in it is followed. */}
        <details
          ref={menu}
          className="group/menu relative md:hidden"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !menu.current?.open) return;
            closeMenu();
            menu.current.querySelector("summary")?.focus();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) closeMenu();
          }}
        >
          <summary
            aria-label="Menu"
            className={buttonVariants({
              variant: "outline",
              size: "icon",
              className: "list-none [&::-webkit-details-marker]:hidden",
            })}
          >
            <Menu aria-hidden />
          </summary>
          <nav
            aria-label="Site"
            className="absolute top-[calc(100%+0.375rem)] right-0 z-10 flex min-w-48 flex-col rounded-xl border bg-card p-1.5 shadow-(--shadow-overlay)"
          >
            {LINKS.map((link) => (
              <Link
                key={link.to}
                to={link.to}
                onClick={closeMenu}
                className="flex min-h-11 items-center rounded-lg px-3 text-sm font-medium hover:bg-muted aria-[current=page]:text-brand-text"
              >
                {link.label}
              </Link>
            ))}
          </nav>
        </details>
      </div>
    </header>
  );
}

export function PublicFooter({ className }: { className?: string }) {
  return (
    <footer
      className={cn(
        "mx-auto flex w-full max-w-7xl shrink-0 flex-col items-center gap-2 px-[var(--page-inset)] pb-[max(2rem,env(safe-area-inset-bottom))] text-[0.8125rem] text-faint-foreground sm:flex-row sm:justify-between",
        className,
      )}
    >
      <span>Built by Stefan Ruzitschka</span>
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
        <a href="https://github.com/intar-dev" className={footerLinkClassName}>
          GitHub
        </a>
        <a href="mailto:hello@intar.dev" className={footerLinkClassName}>
          Sponsorships
        </a>
        <Link to="/imprint" className={footerLinkClassName}>
          Legal notice
        </Link>
        <Link to="/privacy" className={footerLinkClassName}>
          Privacy
        </Link>
      </div>
    </footer>
  );
}

/** The canvas, header and footer around a public page's content. */
export function PublicPage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-canvas pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      <PublicHeader />
      <main className="flex flex-1 flex-col">
        {children}
      </main>
      <PublicFooter className="pt-8" />
    </div>
  );
}
