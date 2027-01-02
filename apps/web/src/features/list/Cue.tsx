import { useEffect, useRef, useState } from 'react';
import './list.css';

/** The last child of a scrolling column: says that there is more below, until the end is in view. */
export default function Cue() {
  const end = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => setMore(!entries[entries.length - 1]!.isIntersecting), {
      root: end.current!.parentElement,
      rootMargin: '0px 0px 8px 0px',
    });
    observer.observe(end.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div className="mp-cue" data-more={more || undefined} aria-hidden="true">
        <span>more below</span>
      </div>
      <i ref={end} className="mp-end" aria-hidden="true" />
    </>
  );
}
