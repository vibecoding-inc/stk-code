in vec2 uv;
in vec4 color;
out vec4 o_diffuse_color;

uniform sampler2D font_texture;
uniform float opacity;

void main()
{
    vec4 col = texture(font_texture, uv);
    float alpha = col.a * opacity;
    if (alpha < 0.01)
    {
        discard;
    }
    o_diffuse_color = vec4(col.xyz * color.xyz * alpha, alpha);
}
