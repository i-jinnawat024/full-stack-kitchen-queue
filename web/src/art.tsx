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

/** Beside the queue while something is being cooked. */
export function LittleWok() {
  return (
    <svg className="little-wok" viewBox="76 44 184 100" aria-hidden="true">
      <g className="toss">
        <rect className="bit pork" x="118" y="58" width="17" height="11" rx="4" />
        <path className="bit leaf" d="M140 66c2-10 12-12 18-10-1 8-8 14-18 10z" />
        <circle className="bit chili" cx="170" cy="63" r="5" />
      </g>
      <g className="wok tossing">
        <path className="handle" d="M206 70 252 56" />
        <path className="pan" d="M88 66h124c-2 26-24 42-62 42s-60-16-62-42z" />
        <path className="pan-rim" d="M86 66h128" />
      </g>
    </svg>
  )
}

/** Nothing to cook: the shop's cat has the stool to itself. */
export function CatNap() {
  return (
    <svg className="cat-nap" viewBox="10 -14 200 240" aria-hidden="true">
      <Stool />
      <g className="cat">
        <path className="tail" d="M154 48c20 2 24 20 14 34-5 8-3 16 4 18" />
        <g className="breath">
          <path className="fur" d="M60 61c-6-30 20-47 54-47 32 0 52 19 48 47z" />
          <path className="patch" d="M112 14c22-1 41 8 48 25-16 6-41-2-48-25z" />
          <path className="haunch" d="M118 60c-2-18 10-28 24-26" />
        </g>
        <path className="fur" d="m42 28 5-17 14 9h10l14-9 4 17c5 18-5 33-23 33s-29-15-24-33z" />
        <path className="patch" d="m42 28 5-17 14 9c-1 8-8 14-19 13z" />
        <path className="face" d="M51 40q4 4 8 0M72 40q4 4 8 0M63 46h5l-2.500 3zM40 45l-10-2M40 50l-10 2M91 45l10-2M91 50l10 2" />
      </g>
      <g className="snore">
        <path d="M96 4h9l-9 10h9" />
        <path d="M112 -10h7l-7 8h7" />
      </g>
    </svg>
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
