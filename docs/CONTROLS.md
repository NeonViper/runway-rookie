# Controls Reference

All controls are keyboard by default and can be rebound on the **Settings**
screen (the binding list there shows the current key for every action; click a
row and press the new key). The default mapping follows the usual flight-sim
convention: hands on a yoke, left hand on the throttle quadrant.

## Flight controls

| Action | Key | Notes |
| --- | --- | --- |
| Nose down / nose up (pitch) | **S** / **W** | Pulling back raises the nose. Axes ease back toward neutral on release (toggleable in Settings → *auto-center*). Pitch also eases off while held if the aeroplane is answering faster than a healthy rotation asks for. |
| Roll left / right | **A** / **D** | |
| Yaw left / right (rudder) | **Q** / **E** | Use right rudder through the takeoff roll to counter torque and P-factor. |
| Throttle up / down | **Left Shift** / **Left Ctrl** | Smooth first-order engine spool (≈0.9 s time constant). |
| Trim nose up / down | **.** / **,** | Trims the elevator so hands-off flight holds the current speed. |
| Flaps down / up | **V** / **F** | Detents UP / 10° / 20° / 30°; actuators take 6 s for full travel. Watch VFE on the HUD. |
| Landing gear | **G** | Toggle; 4.5 s transit. Do not exceed 149 kt (85 kt with flaps extended). |
| Wheel brakes | **B** (hold) | Applied while held; both wheels. |
| Parking brake | **K** (toggle) | Holds the aeroplane on the ground. |

## Engine and systems

| Action | Key | Notes |
| --- | --- | --- |
| Master battery / alternator | **O** (toggle) | First step of every start. |
| Starter | **M** (hold) | Cranks the engine. It catches once it has been turned over long enough **with a little throttle on** (the real "hold the starter and add a touch of power" procedure); release M after it catches. |
| Mixture richer / leaner | **[** / **]** | 10% steps. Full rich on the ground; lean it as density altitude rises to keep the power coming back. The instructor calls out a dangerously lean mixture. |
| Carburettor heat | **X** (toggle) | Anti-ice for the carburettor. A little power loss while it is on is normal. |
| Camera | **C** | Cycles cockpit → chase → external → cinematic. |
| Toggle HUD | **H** | Hides/shows the modern HUD overlay. |
| Pause | **P** | Also **Esc** opens the pause/menu screen. |
| Restart | **R** | Restarts the current lesson or free flight. |
| Menu | **Esc** | Pause screen → main menu. |

## Mouse

- **Click on the 3D view** — starts the audio engine (browsers require a user
  gesture before sound can play).
- **Drag** — orbits the camera, but only in the free/orbit view; the flight
  cameras keep flying the aeroplane.
- **Wheel** — zooms the free camera.

### Mouse flying (optional)

Turn on **Settings → Mouse flying** to fly with the mouse instead of — or on
top of — the keyboard:

- **Move the pointer over the 3D view** — its offset from the screen centre
  becomes a virtual stick: up/down for pitch, left/right for roll (with a small
  dead zone; it eases off when the pointer leaves the view). It adds to the
  keyboard axes, so the two blend.
- **Hold the right mouse button** — rudder, in the direction you are pointing.
- **Wheel** — the throttle lever while a flight is up (zoom stays on the free
  camera otherwise).

## Conditions and performance (Settings screen)

- **Wind speed / Wind from / Turbulence** — the weather is yours to set: wind
  strength 0–15 m/s, direction 0–360°, turbulence 0–1, and **New pattern**
  rolls a fresh gust pattern. Changes apply to the next flight immediately and
  persist.
- **Adaptive quality** — when on, render quality follows the machine: sustained
  low frame rates step shadows and detail down, sustained headroom steps them
  back up to the quality you chose (which acts as the ceiling). Every step is
  announced with a toast.

## Browser-shortcut safety

Bound keys are intercepted with `preventDefault` while the game has focus, so
W/A/S/D and friends never scroll or trigger browser behaviour mid-flight, and
text inputs (the settings screen) are ignored by the flight bindings. When the
window loses focus, every held control is released — alt-tabbing away with a
key down will not leave the throttle stuck open.

## First flight, step by step

1. Click **Free Flight** (or a lesson). Click the 3D view once so audio can start.
2. Press **O** (master), add a *little* throttle with **Left Shift**, then hold
   **M** until the engine catches — watch RPM on the panel and the engine-status
   light. Holding **M** with no throttle cranks forever without catching, exactly
   like the real procedure the lesson hints describe.
3. Release **K** (parking brake), add throttle with **Left Shift**, and steer with
   **Q/E** to hold the centreline while taxiing to the runway.
4. Full throttle; as the aeroplane accelerates past ~59 kt (**Vr**), pull gently
   on **W** to rotate. The instructor calls each milestone.
5. Climb out, then practice turns with coordinated **A/D** + **Q/E**, and speed
   management with the throttle and trim.
6. To land: reduce throttle, extend gear (**G**) and flaps (**V**), establish a
   stable approach (~68 kt, flaps 20), flare near the threshold with gentle **W**
   pulses, touch down main wheels first, then brake with **B**.

Every landing produces a scored report — alignment, approach speed, descent
rate, touchdown spot, impact, configuration, runway retention and stopping —
with an overall tier from *Excellent* down to *Runway excursion*.