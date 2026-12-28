/** Número que gira até o valor, como um contador mecânico. O texto real fica para leitores de tela. */
export function RollingDigits({ value }: { value: string }) {
  return (
    <span className="roll">
      <span className="sr-only">{value}</span>
      <span aria-hidden className="roll-cells">
        {[...value].map((c, i) =>
          /\d/.test(c) ? (
            <span className="roll-cell" key={i}>
              <span className="roll-strip" style={{ '--d': c, transitionDelay: `${i * 35}ms`, animationDelay: `${i * 35}ms` } as React.CSSProperties}>
                {'0123456789'.split('').map((n) => (
                  <span key={n}>{n}</span>
                ))}
              </span>
            </span>
          ) : (
            <span className="roll-gap" key={i} />
          ),
        )}
      </span>
    </span>
  );
}
