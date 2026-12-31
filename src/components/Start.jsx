/** What the app opens with: color, or do puzzles. */
export default function Start({ onColor, onPuzzles }) {
  return (
    <div className="start">
      <div className="brand"><span className="logo" aria-hidden>◆</span> Mystery Color</div>
      <div className="start-row">
        <button className="start-btn start-color" onClick={onColor}>
          <svg viewBox="0 0 200 150" aria-hidden>
            <path d="M22 118C40 70 66 128 92 88s46-30 40 6 34 34 48 4" fill="none" stroke="#fff" strokeWidth="13" strokeLinecap="round" />
            {[['#ffd93d', 34, -14], ['#37c871', 78, -5], ['#3f8cff', 122, 5]].map(([c, x, r]) => (
              <g key={c} transform={`translate(${x} 8) rotate(${r} 17 50)`}>
                <path d="M11 20L17 2l6 18z" fill={c} /><rect x="6" y="19" width="22" height="11" rx="3" fill="#2b2b31" />
                <rect x="4" y="28" width="26" height="54" rx="5" fill="#fff" /><rect x="4" y="60" width="26" height="22" rx="5" fill={c} />
              </g>
            ))}
          </svg>
          <b>Color</b>
        </button>
        <button className="start-btn start-puzzle" onClick={onPuzzles}>
          <svg viewBox="0 0 200 150" aria-hidden>
            <g stroke="#1f1f24" strokeOpacity=".28" strokeWidth="2">
              <path d="M44 20h54v17a11 11 0 110 22v17H81a11 11 0 11-22 0H44z" fill="#ffd93d" />
              <path d="M98 20h54v56h-17a11 11 0 10-22 0H98V59a11 11 0 100-22z" fill="#ff6b6b" />
              <path d="M44 76h15a11 11 0 1022 0h17v17a11 11 0 100 22v17H44z" fill="#3f8cff" />
              <path d="M98 76h15a11 11 0 1122 0h17v56H98v-17a11 11 0 110-22z" fill="#37c871" transform="translate(13 9) rotate(7 125 104)" />
            </g>
          </svg>
          <b>Puzzles</b>
        </button>
      </div>
    </div>
  );
}
