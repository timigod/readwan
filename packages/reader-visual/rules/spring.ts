/** One axis of motion. Critically damped, so it never overshoots a target it starts at rest from. */
export interface Spring {
  value: number;
  velocity: number;
  target: number;
}

export const SPRING_OMEGA = 18;

export const restingSpring = (value: number): Spring => ({ value, velocity: 0, target: value });

/** Exact closed-form step, so the path is the same at 60 Hz, 120 Hz or after a dropped frame. */
export function stepSpring(s: Spring, dtSeconds: number, omega: number = SPRING_OMEGA): Spring {
  const d = s.value - s.target;
  const k = s.velocity + omega * d;
  const decay = Math.exp(-omega * dtSeconds);
  return {
    value: s.target + (d + k * dtSeconds) * decay,
    velocity: (s.velocity - omega * k * dtSeconds) * decay,
    target: s.target,
  };
}

export function isAtRest(s: Spring, positionEpsilon: number): boolean {
  return Math.abs(s.value - s.target) <= positionEpsilon && Math.abs(s.velocity) <= positionEpsilon * 20;
}
