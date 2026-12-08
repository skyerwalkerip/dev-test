function create(ctx) {
  ctx.state.onGround = false;
}

function update(ctx, dt) {
  const speed = 100;
  if (ctx.input.isDown("LEFT")) {
    ctx.vx = -speed;
    ctx.flip(true);
  } else if (ctx.input.isDown("RIGHT")) {
    ctx.vx = speed;
    ctx.flip(false);
  } else {
    ctx.vx = 0;
  }

  if (ctx.input.justPressed("UP") && ctx.onGround) {
    ctx.vy = -300;
  }
}

function onCollide(ctx, other) {
  if (other.tag === "ground") {
    ctx.onGround = true;
  }
  if (other.tag === "coin") {
    other.destroy();
    ctx.shared.coinsCollected = (ctx.shared.coinsCollected || 0) + 1;
    if (ctx.shared.coinsCollected >= 3) {
      ctx.win("All coins collected!");
    }
  }
}
