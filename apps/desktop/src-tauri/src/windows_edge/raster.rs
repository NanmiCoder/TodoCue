use super::motion::{Light, Shape};
use std::f32::consts::{FRAC_PI_2, TAU};

pub const BLACK: u32 = 0x050608;
pub const WHITE: u32 = 0xf8f9fb;
pub const MUTED: u32 = 0xa5adb9;
pub const MARGIN: i32 = 18;

fn smooth(value: f32) -> f32 {
    let amount = value.clamp(0., 1.);
    amount * amount * (3. - 2. * amount)
}

fn mix(base: u32, ink: u32, amount: f32) -> u32 {
    let weight = (amount.clamp(0., 1.) * 256.).round() as u32;
    let blend = |mask| (((base & mask) * (256 - weight) + (ink & mask) * weight) >> 8) & mask;
    blend(0xff00ff) | blend(0xff00)
}

fn alpha(color: u32, coverage: f32) -> u32 {
    let opacity = coverage.clamp(0., 1.);
    (((255. * opacity).round() as u32) << 24) | mix(0, color, opacity)
}

fn distance(horizontal: f32, vertical: f32, radius: f32) -> f32 {
    let across = radius - horizontal;
    let down = radius - vertical;
    if across <= 0. || down <= 0. {
        -horizontal.min(vertical)
    } else {
        (across * across + down * down).sqrt() - radius
    }
}

pub struct Canvas<'pixels> {
    pub pixels: &'pixels mut [u32],
    pub width: i32,
    pub height: i32,
    pub scale: f32,
    pub opacity: f32,
}

impl<'pixels> Canvas<'pixels> {
    pub fn new(pixels: &'pixels mut [u32], width: i32, height: i32, scale: f64) -> Self {
        debug_assert_eq!(pixels.len(), width as usize * height as usize);
        Self {
            pixels,
            width,
            height,
            scale: scale as f32,
            opacity: 1.,
        }
    }

    pub fn body(&mut self, radius: f32) {
        let width = self.width;
        let height = self.height;
        let radius = (radius * self.scale).min(width.min(height) as f32 * 0.5);
        let corner = radius.ceil() as i32;
        let rim = (self.scale * 0.72).max(1.);
        for (index, row) in self.pixels.chunks_exact_mut(width as usize).enumerate() {
            let vertical = (index as i32).min(height - 1 - index as i32) as f32 + 0.5;
            let reflection = 0.045 + 0.105 * (1. - index as f32 / height as f32).powi(3);
            let paint = |depth: f32| {
                let edge = (depth + rim + 0.5).clamp(0., 1.) * reflection;
                let tint = 0.021 * smooth(1. - index as f32 / (12. * self.scale));
                alpha(mix(BLACK, WHITE, edge + tint), 0.5 - depth)
            };
            row.fill(paint(-vertical));
            let inset = if vertical < radius {
                corner
            } else {
                rim.ceil() as i32
            };
            for column in 0..inset.min((width + 1) / 2) {
                let depth = distance(column as f32 + 0.5, vertical, radius);
                let color = paint(depth);
                row[column as usize] = color;
                row[(width - 1 - column) as usize] = color;
            }
        }
    }

    pub fn shadow(&mut self, radius: f32, margin: i32) {
        let width = self.width;
        let height = self.height;
        let scale = self.scale;
        let radius = (radius * scale).min(width.min(height) as f32 * 0.5 - margin as f32);
        let inset = (margin + radius.ceil() as i32).min((width + 1) / 2);
        for (index, row) in self.pixels.chunks_exact_mut(width as usize).enumerate() {
            let down = index as f32 + 0.5;
            let vertical =
                |shift: f32| (down - shift).min(height as f32 - down + shift) - margin as f32;
            let ambient = vertical(3.5 * scale);
            let cold = vertical(1.5 * scale);
            let shade = |horizontal| {
                let falloff = |down, spread| {
                    let depth = distance(horizontal, down, radius) / scale;
                    smooth(0.66 - depth / spread).powi(2)
                };
                let neutral = 0.29 * falloff(ambient, 22.);
                let transmitted = 0.085 * falloff(cold, 11.);
                let total = neutral + transmitted;
                alpha(
                    mix(0x020305, 0x9a5a3c, transmitted / total.max(0.001)),
                    total,
                )
            };
            row.fill(shade(radius));
            for column in 0..inset {
                let color = shade(column as f32 + 0.5 - margin as f32);
                row[column as usize] = color;
                row[(width - 1 - column) as usize] = color;
            }
        }
    }

    pub fn ink(&mut self, column: i32, row: i32, color: u32, coverage: f32) {
        if column < 0 || row < 0 || column >= self.width || row >= self.height || coverage <= 0. {
            return;
        }
        let pixel = &mut self.pixels[row as usize * self.width as usize + column as usize];
        if *pixel >> 24 == 255 {
            *pixel = 0xff000000 | mix(*pixel, color, coverage.min(1.) * self.opacity);
        }
    }

    pub fn line(&mut self, path: [f32; 4], weight: f32, color: u32, opacity: f32) {
        let [left, top, right, bottom] = path.map(|value| value * self.scale);
        let across = right - left;
        let down = bottom - top;
        let squared = (across * across + down * down).max(0.0001);
        let extent = weight * self.scale * 0.5 + 0.5;
        for row in
            (top.min(bottom) - extent).floor() as i32..(top.max(bottom) + extent).ceil() as i32
        {
            for column in
                (left.min(right) - extent).floor() as i32..(left.max(right) + extent).ceil() as i32
            {
                let horizontal = column as f32 + 0.5 - left;
                let vertical = row as f32 + 0.5 - top;
                let along = ((horizontal * across + vertical * down) / squared).clamp(0., 1.);
                let distance = ((horizontal - across * along).powi(2)
                    + (vertical - down * along).powi(2))
                .sqrt();
                self.ink(column, row, color, (extent - distance).min(1.) * opacity);
            }
        }
    }

    pub fn ring(&mut self, center: [f32; 2], radius: f32, weight: f32, color: u32) {
        let [horizontal, vertical] = center.map(|value| value * self.scale);
        let radius = radius * self.scale;
        let stroke = weight * self.scale * 0.5 + 0.5;
        let extent = radius + stroke;
        for row in (vertical - extent).floor() as i32..(vertical + extent).ceil() as i32 {
            for column in (horizontal - extent).floor() as i32..(horizontal + extent).ceil() as i32
            {
                let distance = ((column as f32 + 0.5 - horizontal).powi(2)
                    + (row as f32 + 0.5 - vertical).powi(2))
                .sqrt();
                self.ink(column, row, color, stroke - (distance - radius).abs());
            }
        }
    }

    pub fn highlight(&mut self, area: [i32; 4], strength: f32) {
        self.tint(area, WHITE, strength);
    }

    pub fn tint(&mut self, area: [i32; 4], color: u32, strength: f32) {
        let [left, top, right, bottom] =
            area.map(|value| (value as f32 * self.scale).round() as i32);
        let radius = 11. * self.scale;
        for row in top.max(0)..bottom.min(self.height) {
            let vertical = (row - top).min(bottom - 1 - row) as f32 + 0.5;
            for column in left.max(0)..right.min(self.width) {
                let horizontal = (column - left).min(right - 1 - column) as f32 + 0.5;
                let coverage = 0.5 - distance(horizontal, vertical, radius);
                self.ink(column, row, color, coverage.min(1.) * strength);
            }
        }
    }

    fn bead(&mut self, horizontal: f32, vertical: f32, radius: f32, tint: f32) {
        let point = [horizontal, vertical, horizontal, vertical];
        self.line(point, radius * 2. + 2.6, BLACK, 1.);
        self.line(point, radius * 2., mix(0xf26a2e, 0xffe2d2, tint), 1.);
    }

    fn sweep(&mut self, radius: f32, phase: f32) {
        let width = self.width as f32 / self.scale;
        let height = self.height as f32 / self.scale;
        let radius = radius.min(width.min(height) * 0.5);
        let inset = 1.3;
        if radius <= inset {
            return;
        }
        let across = width - 2. * radius;
        let down = height - 2. * radius;
        let turn = (radius - inset) * FRAC_PI_2;
        let half = across + down + 2. * turn;
        let point = |length: f32| {
            let distance = length.rem_euclid(half * 2.);
            let local = distance % half;
            let (horizontal, vertical) = if local < across {
                (radius + local, inset)
            } else if local < across + turn {
                let (sine, cosine) = ((local - across) / (radius - inset)).sin_cos();
                (
                    width - radius + (radius - inset) * sine,
                    radius - (radius - inset) * cosine,
                )
            } else if local < across + turn + down {
                (width - inset, radius + local - across - turn)
            } else {
                let (sine, cosine) = ((local - across - turn - down) / (radius - inset)).sin_cos();
                (
                    width - radius + (radius - inset) * cosine,
                    height - radius + (radius - inset) * sine,
                )
            };
            if distance < half {
                (horizontal, vertical)
            } else {
                (width - horizontal, height - vertical)
            }
        };
        let tail = (half * 0.35).min(132.);
        let head = phase * (2. * half + tail);
        let mut previous = point(head);
        for index in 1..=72 {
            let fade = index as f32 / 72.;
            let length = head - tail * fade;
            let next = point(length);
            if (0. ..=2. * half).contains(&length) {
                let color = mix(0xffe2d2, 0xf26a2e, smooth(fade * 2.4));
                self.line(
                    [previous.0, previous.1, next.0, next.1],
                    1.65 - 0.7 * fade,
                    color,
                    smooth(1. - fade) * 0.9,
                );
            }
            previous = next;
        }
    }

    // Clockwise from twelve o'clock. Sample only the narrow band outside the lens.
    fn countdown(&mut self, center: [f32; 2], radius: f32, progress: f32) {
        let [x, y] = center.map(|value| value * self.scale);
        let radius = radius * self.scale;
        let stroke = self.scale + 0.5;
        let extent = radius + stroke;
        let angle = progress.clamp(0., 1.) * TAU;
        let (sine, cosine) = angle.sin_cos();
        for row in (y - extent).floor() as i32..(y + extent).ceil() as i32 {
            for column in (x - extent).floor() as i32..(x + extent).ceil() as i32 {
                let dx = column as f32 + 0.5 - x;
                let dy = row as f32 + 0.5 - y;
                let coverage = stroke - ((dx * dx + dy * dy).sqrt() - radius).abs();
                if coverage <= 0. {
                    continue;
                }
                let theta = dx.atan2(-dy).rem_euclid(TAU);
                let head = ((dx - radius * sine).powi(2) + (dy + radius * cosine).powi(2)).sqrt();
                let fill = if theta <= angle {
                    1.
                } else {
                    (stroke - head).clamp(0., 1.)
                };
                let ice = mix(0xff8a50, 0xffe2d2, smooth(1. - head / (5. * self.scale)));
                self.ink(column, row, mix(0x3d2a20, ice, fill), coverage);
            }
        }
    }

    pub fn instrument(&mut self, shape: Shape, light: Light) {
        if let Some(phase) = light.sweep {
            self.sweep(shape.radius, phase);
        }
        let (sine, cosine) = light.phase.sin_cos();
        let drift = sine * 0.22 + light.follow * 0.68;
        let [center_x, center_y, size] = shape.lens;
        let lens_size = size * (1. + light.rebound + 0.12 * light.pulse);
        if let Some(progress) = light.progress {
            self.countdown([center_x, center_y], lens_size + 3.5, progress);
        } else if light.approach > 0. {
            // A reminder within half an hour: a halo that warms up as it nears (the last minute is
            // the countdown arc instead).
            let warmth = light.approach.clamp(0., 1.);
            self.ring(
                [center_x, center_y],
                lens_size + 3.,
                0.9 + 0.8 * warmth,
                mix(0x3d2a20, 0xff8a50, 0.25 + 0.75 * warmth),
            );
        }
        if light.pulse > 0. {
            self.ring(
                [center_x, center_y],
                lens_size + 2. + 3. * light.pulse,
                1.35,
                mix(BLACK, 0xffb08c, 0.85 * light.pulse),
            );
        }
        let [horizontal, vertical, radius] =
            [center_x, center_y, lens_size].map(|value| value * self.scale);
        for row in (vertical - radius - 1.) as i32..=(vertical + radius + 1.) as i32 {
            for column in (horizontal - radius - 1.) as i32..=(horizontal + radius + 1.) as i32 {
                let across = (column as f32 + 0.5 - horizontal) / radius;
                let down = (row as f32 + 0.5 - vertical) / radius;
                let squared = across * across + down * down;
                let coverage = 0.5 + (1. - squared.sqrt()) * radius;
                if coverage > 0. {
                    let color = glass(across, down, squared.min(1.), drift, cosine);
                    self.ink(column, row, color, coverage);
                }
            }
        }
        if let Some(amount) = light.unread {
            // Keep the unread dot clear of a simultaneous countdown.
            let offset = if light.progress.is_some() {
                size * 0.47
            } else {
                size * 0.78
            };
            self.bead(
                center_x + offset,
                center_y + offset,
                2.7 + 0.95 * amount,
                0.34 + 0.62 * amount,
            );
        }
    }
}

fn glass(across: f32, down: f32, squared: f32, drift: f32, cosine: f32) -> u32 {
    let normal = (1. - squared).sqrt();
    let sample = |eta: f32| {
        let bend = eta * normal - (1. - eta * eta * squared).sqrt();
        let plane = 1. + (normal + 0.55) * bend / (eta - normal * bend);
        let stripe = (down + across * (0.36 - drift * 0.33)) * plane - 0.15 * drift;
        let depth = smooth((stripe + 0.44) / 0.68);
        let body = mix(0xffe2d2, 0xf26a2e, depth);
        let trough = smooth((stripe + 0.13) / 0.46);
        let base = mix(body, 0x4a1604, trough * 0.92);
        let caustic = smooth(1. - (stripe - 0.37 - 0.026 * cosine).abs() / 0.19);
        mix(base, 0xffbf9e, caustic * 0.92)
    };
    let refracted = (sample(1. / 1.48) & 0xff0000)
        | (sample(1. / 1.50) & 0x00ff00)
        | (sample(1. / 1.52) & 0x0000ff);
    let fresnel = 0.04 + 0.96 * (1. - normal).powi(5);
    let rim = smooth((squared - 0.73) / 0.27);
    let specular =
        smooth(1. - ((across + 0.32 - drift * 0.26).powi(2) + (down + 0.56).powi(2)) / 0.13);
    mix(refracted, 0xfff4ee, fresnel + rim * 0.38 + specular * 0.88)
}
