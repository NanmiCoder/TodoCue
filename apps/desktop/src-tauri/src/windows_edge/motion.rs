use super::model::{Bounds, Dock, Mode, Point, Surface, FOOTER, SUMMARY_HEADER, WIDTH};
use crate::notch_display::Placement;
use std::f32::consts::TAU;

const SETTLE_MS: u64 = 320;
const CYCLE_MS: u64 = 5000;
const GATHER_MS: u64 = 96;
const SWEEP_END_MS: u64 = 1190;
const RECEIPT_MS: u64 = 620;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shape {
    pub width: f32,
    pub height: f32,
    pub radius: f32,
    pub lens: [f32; 3],
    pub reading: [f32; 3],
}

impl Shape {
    pub fn new(mode: Mode, side: Placement, rows: usize, focus: bool) -> Self {
        let (width, height) = mode.size(side, rows);
        let vertical = matches!(side, Placement::Left | Placement::Right);
        let (lens, reading) = match mode {
            Mode::Bar if vertical => ([16., 17., 8.], [16., 44., 16.]),
            Mode::Bar => ([17., 16., 8.], [44., 16., 16.]),
            Mode::List if focus => ([30., 32., 12.], [301., 32., 21.]),
            Mode::List => ([30., 32., 12.], [322., 32., 21.]),
            Mode::Compose => ([28., 28., 9.], [322., 28., 0.]),
            Mode::Summary => ([31., 41., 12.], [316., 41., 0.]),
            Mode::Receipt => ([31., 41., 12.], [319., 42., 23.]),
            Mode::Celebration | Mode::Error => ([26., 26., 11.], [206., 26., 0.]),
        };
        Self {
            width: width as f32,
            height: height as f32,
            radius: mode.radius() as f32,
            lens,
            reading,
        }
    }

    fn interpolate(self, next: Shape, amount: f32) -> Shape {
        if amount == 1. {
            return next;
        }
        let mix = |start: f32, end: f32| start + (end - start) * amount;
        Shape {
            width: mix(self.width, next.width),
            height: mix(self.height, next.height),
            radius: mix(self.radius, next.radius),
            lens: std::array::from_fn(|index| mix(self.lens[index], next.lens[index])),
            reading: std::array::from_fn(|index| mix(self.reading[index], next.reading[index])),
        }
    }

    pub fn bounds(self, work: Bounds, dock: Dock, scale: f64) -> Bounds {
        work.anchor(
            dock,
            (self.width * scale as f32).round() as i32,
            (self.height * scale as f32).round() as i32,
            scale,
        )
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Light {
    pub phase: f32,
    pub follow: f32,
    pub progress: Option<f32>,
    /// 0–1: how near the next reminder is (see `Data::approach`).
    pub approach: f32,
    pub unread: Option<f32>,
    pub sweep: Option<f32>,
    pub pulse: f32,
    pub rebound: f32,
}

fn ease(amount: f32) -> f32 {
    let value = amount.clamp(0., 1.);
    value * value * (3. - 2. * value)
}

pub fn notice_moving(surface: &Surface, now: u64) -> bool {
    let age = now.saturating_sub(surface.started);
    match surface.mode {
        Mode::Summary => surface.automatic && age <= SWEEP_END_MS,
        Mode::Receipt => age <= RECEIPT_MS,
        _ => false,
    }
}

pub fn title_opacity(surface: &Surface, now: u64, reduced: bool) -> f32 {
    if !surface
        .receipt
        .as_ref()
        .is_some_and(|receipt| receipt.minutes.is_none())
    {
        return 1.;
    }
    if reduced {
        return 0.;
    }
    1. - ease((now.saturating_sub(surface.started) as f32 - 80.) / 340.)
}

impl Light {
    pub fn illuminate(&mut self, surface: &Surface, now: u64, reduced: bool, active: bool) {
        if matches!(surface.mode, Mode::Bar | Mode::List) {
            self.approach = surface.data.approach(now);
            self.progress = surface.data.progress(now).map(|value| {
                if reduced || !active {
                    (value * 60.).floor() / 60.
                } else {
                    value
                }
            });
            if !surface.data.unhandled.is_empty() && !surface.data.privacy && !surface.data.quiet {
                self.unread = Some(if !reduced {
                    let phase = (now % CYCLE_MS) as f32 * TAU / CYCLE_MS as f32;
                    0.5 - 0.5 * phase.cos()
                } else {
                    0.7
                });
            }
        }
        if reduced || !notice_moving(surface, now) {
            return;
        }
        let age = now.saturating_sub(surface.started) as f32;
        if surface.mode == Mode::Summary {
            if age >= 210. {
                let elapsed = (age - 210.) / (SWEEP_END_MS as f32 - 210.);
                self.sweep = Some(ease(elapsed));
            }
            let beat = |start: f32| ((age - start) / 260.).clamp(0., 1.);
            let urgent = surface.reminder.as_ref().is_some_and(|item| item.urgent);
            let phase = if urgent && age >= 525. {
                beat(525.)
            } else {
                beat(188.)
            };
            self.pulse = (phase * std::f32::consts::PI).sin().max(0.);
        } else {
            let time = age / 1000.;
            self.rebound = -0.24 * (-6.7 * time).exp() * (22. * time).sin();
        }
    }
}

#[derive(Default)]
pub struct Motion {
    start: Option<Shape>,
    target: Option<Shape>,
    started: u64,
    previous: Option<u64>,
    cycle: u64,
    follow: f32,
    pub gather: bool,
    delay: u64,
    pub moving: bool,
}

fn expansion(age: u64, delay: u64) -> f32 {
    if delay == 0 {
        return spring(age);
    }
    const GATHER: f32 = 0.014;
    if age < delay {
        -GATHER * ease(age as f32 / delay as f32)
    } else {
        spring(age - delay) * (1. + GATHER) - GATHER
    }
}

fn spring(elapsed: u64) -> f32 {
    if elapsed >= SETTLE_MS {
        return 1.;
    }
    let seconds = elapsed as f32 * 0.001;
    let (sine, cosine) = (16. * seconds).sin_cos();
    1. - (-22. * seconds).exp() * (cosine + 22. / 16. * sine)
}

pub struct Landing {
    pointer: Point,
    origin: Bounds,
    initial: Shape,
    destination: Bounds,
    started: u64,
}

impl Landing {
    pub fn new(
        side: Placement,
        pointer: Point,
        origin: Bounds,
        destination: Bounds,
        tick: u64,
    ) -> Self {
        Self {
            pointer,
            origin,
            initial: Shape::new(Mode::Bar, side, 0, false),
            destination,
            started: tick,
        }
    }

    pub fn frame(&self, tick: u64, target: Shape) -> Option<(Shape, Bounds)> {
        let elapsed = tick.saturating_sub(self.started);
        if elapsed >= SETTLE_MS || self.origin == self.destination {
            return None;
        }
        let amount = spring(elapsed);
        let blend = |start: i32, end: i32| {
            let distance = (end - start) as f32;
            let overshoot = (distance * (amount - 1.)).clamp(-2., 2.);
            if amount > 1. {
                end + overshoot.round() as i32
            } else {
                start + (distance * amount).round() as i32
            }
        };
        let bounds = Bounds {
            left: blend(self.origin.left, self.destination.left),
            top: blend(self.origin.top, self.destination.top),
            width: blend(self.origin.width, self.destination.width),
            height: blend(self.origin.height, self.destination.height),
        };
        let mut shape = self.initial.interpolate(target, amount);
        shape.radius = shape.width.min(shape.height) * 0.5;
        Some((shape, bounds))
    }

    pub fn matches(&self, bar: Bounds) -> bool {
        self.destination == bar
    }

    pub fn blocks_hover(&self, pointer: Point, tolerance: i32) -> bool {
        !pointer.moved(self.pointer, tolerance)
    }
}

impl Motion {
    fn age(&self, tick: u64) -> u64 {
        let elapsed = tick.saturating_sub(self.started);
        // User-initiated opens have no windup. Speed the spring and text fade
        // together so the panel doesn't sit empty or expose clipped controls.
        if self.delay == 0
            && self.start.zip(self.target).is_some_and(|(start, target)| {
                start.width < target.width && target.width == WIDTH as f32
            })
        {
            elapsed.saturating_add(elapsed / 2)
        } else {
            elapsed
        }
    }

    pub fn step(
        &mut self,
        tick: u64,
        target: Shape,
        follow: f32,
        animate: bool,
        cycle: bool,
    ) -> (Shape, f32, Light) {
        if self.target != Some(target) || !animate {
            let elapsed = self.age(tick);
            self.start = if animate {
                self.start
                    .zip(self.target)
                    .map(|(start, end)| start.interpolate(end, expansion(elapsed, self.delay)))
            } else {
                None
            };
            self.target = Some(target);
            self.delay = if self.gather && self.start.is_some() {
                GATHER_MS
            } else {
                0
            };
            self.started = tick;
        }
        let start = *self.start.get_or_insert(target);
        let age = self.age(tick);
        let morphing = start != target && age < SETTLE_MS + self.delay;
        let shape = if morphing {
            start.interpolate(target, expansion(age, self.delay))
        } else {
            target
        };
        let expanding_panel = target.width == WIDTH as f32
            && (start.width < target.width
                || target.height == (SUMMARY_HEADER + FOOTER) as f32
                    && start.height < target.height);
        let opacity = if morphing && expanding_panel {
            ease((age.saturating_sub(self.delay) as f32 - 134.) / 92.)
        } else if morphing && (start.width != target.width || start.lens != target.lens) {
            ease((age.saturating_sub(self.delay) as f32 - 42.) / 112.)
        } else {
            1.
        };
        let delta = self
            .previous
            .replace(tick)
            .map_or(0, |last| tick.saturating_sub(last));
        if animate && cycle {
            self.cycle = (self.cycle + delta.min(160)) % CYCLE_MS;
        }
        let goal = if animate { follow.clamp(-1., 1.) } else { 0. };
        self.follow += (goal - self.follow) * (1. - (-(delta.min(48) as f32) / 64.).exp());
        if !animate || (self.follow - goal).abs() < 0.006 {
            self.follow = goal;
        }
        self.moving = morphing || self.follow != goal;
        let light = Light {
            phase: self.cycle as f32 * TAU / CYCLE_MS as f32,
            follow: self.follow,
            ..Light::default()
        };
        (shape, opacity, light)
    }
}

pub fn follow(bounds: Bounds, pointer: Point) -> f32 {
    let (distance, extent) = if bounds.width >= bounds.height {
        (pointer.0 - bounds.left, bounds.width)
    } else {
        (pointer.1 - bounds.top, bounds.height)
    };
    2. * distance as f32 / extent.max(1) as f32 - 1.
}
