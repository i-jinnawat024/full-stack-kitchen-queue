import type { ReactNode } from 'react'
import type { Status } from './api'

/*
 * The shop in drawings: a red plastic stool, a wok and a fried egg on rice.
 * The stool stands with a hot plate on it while the shop is open and goes up on
 * the table when it closes. All of it is decoration: the words beside it say the same.
 */

/** The plastic stool of every street kitchen, drawn standing. CSS turns it over. */
export function Stool({ up }: { up?: boolean }) {
  return (
    <g className={up ? 'stool up' : 'stool'}>
      <path className="far" d="M62 84h96l12 122h-16l-11-94H77l-11 94H50z" />
      <path className="rung" d="M48 158h124v13H48z" />
      <path className="near" d="M50 74h120l24 146h-23l-15-92q-2-14-16-14H80q-14 0-16 14l-15 92H26z" />
      <path className="slots" d="M90 93v9M110 93v9M130 93v9" />
      <rect className="seat" x="40" y="60" width="140" height="22" rx="9" />
    </g>
  )
}

/** Rice, basil and a fried egg. Its foot stands on y = 60, its middle is x = 110. */
function HotPlate() {
  return (
    <g>
      <path className="steam" d="M88 8c-7-8 7-14 0-22M110 2c-7-8 7-14 0-22M132 8c-7-8 7-14 0-22" />
      <g className="plate">
        <path className="rice" d="M64 44c4-20 22-28 46-28s42 8 46 28z" />
        <path className="basil" d="M66 42c2-10 12-15 22-13 8 2 10 8 8 14zM138 27c8 0 15 6 17 15h-22c-3-6-1-13 5-15z" />
        <path className="egg" d="M86 25c2-9 14-13 26-12 14 0 26 3 27 11 1 6-6 6-9 10-4 5-9 1-14 3-6 3-10 0-14-2-6-1-17-2-16-10z" />
        <ellipse className="yolk" cx="112" cy="20" rx="11" ry="8" />
        <path className="dish-rim" d="M48 42h124c-2 11-16 18-34 18H82c-18 0-32-7-34-18z" />
      </g>
    </g>
  )
}

/** For the top of the page while the shop is open. */
export function OpenArt() {
  return (
    <svg className="open-art" viewBox="20 -26 180 246" aria-hidden="true">
      <Stool />
      <HotPlate />
    </svg>
  )
}

/** What happens to the order right now. Nothing for one that waits for money or is over. */
export function OrderScene({ status }: { status: Status }) {
  let scene: ReactNode
  if (status === 'READY') {
    scene = (
      <g transform="translate(28 58) scale(1.2)">
        <HotPlate />
      </g>
    )
  } else if (status === 'CONFIRMED' || status === 'PREPARING') {
    scene = (
      <>
        {status === 'PREPARING' ? (
          <g className="flames">
            <path className="outer" d="M112 142c-8-14 6-20 6-34 12 8 10 16 16 20 2-10 8-14 10-26 12 8 14 18 18 26 4-6 6-12 14-20 0 14 20 20 8 34z" />
            <path className="inner" d="M128 142c-4-8 4-12 6-20 6 4 6 8 10 12 4-6 4-10 8-16 6 6 8 12 10 16 4-2 4-6 8-10 0 8 8 12 4 18z" />
          </g>
        ) : (
          // The order hangs on the rail until somebody takes it.
          <g className="slip-art">
            <path className="string" d="M54 0v22" />
            <path className="paper" d="M30 22h48v66l-8-6-8 6-8-6-8 6-8-6-8 6z" />
            <path className="ink-lines" d="M39 38h30M39 50h22M39 62h26" />
          </g>
        )}
        <path className="burner" d="M104 142h92v8h-92zM112 150h10v10h-10zM178 150h10v10h-10z" />
        {status === 'PREPARING' && (
          <g className="toss">
            <rect className="bit pork" x="118" y="58" width="17" height="11" rx="4" />
            <path className="bit leaf" d="M140 66c2-10 12-12 18-10-1 8-8 14-18 10z" />
            <rect className="bit pork" x="150" y="59" width="15" height="10" rx="4" />
            <circle className="bit chili" cx="174" cy="63" r="5" />
          </g>
        )}
        {/* Cold, it sits on the burner; at work, it is held over the fire. */}
        <g className={status === 'PREPARING' ? 'wok tossing' : undefined} transform={status === 'PREPARING' ? undefined : 'translate(0 34)'}>
          <path className="handle" d="M206 70 252 56" />
          <path className="pan" d="M88 66h124c-2 26-24 42-62 42s-60-16-62-42z" />
          <path className="pan-rim" d="M86 66h128" />
        </g>
      </>
    )
  } else return null
  return (
    <div className="scene">
      <svg viewBox="0 0 320 160" aria-hidden="true">
        {scene}
      </svg>
    </div>
  )
}

/** Stands in for a photo the shop has not taken yet. */
export function EmptyPlate() {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="42" r="30" />
      <circle cx="50" cy="42" r="20" />
    </svg>
  )
}
